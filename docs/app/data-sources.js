/**
 * Clearway — tool layer.
 *
 * Every outside read in this app goes through `Toolbox`: one place that owns caching,
 * timeouts, retries with jitter, a per-host circuit breaker, and the run's call budget.
 * Each call is recorded so the trace can show exactly what was asked, what answered, how
 * long it took, and whether the value came from the cache.
 *
 * Sources
 *   api.weather.gov   observations, TAF products, active alerts   (NWS, public domain-ish
 *                     federal data, CORS-enabled)
 *   app/data/airports.json  OurAirports extract (public domain) shipped with the site
 */

export class ToolError extends Error {
  constructor(kind, message, meta = {}) {
    super(message);
    this.name = 'ToolError';
    this.kind = kind; // network | http | timeout | circuit_open | budget | schema
    this.meta = meta;
  }
}

/** Hard limit on how much work one run may do, so a slow source cannot hang a verdict. */
export class Budget {
  constructor({ maxCalls = 24, maxWallMs = 30000 } = {}) {
    this.maxCalls = maxCalls;
    this.maxWallMs = maxWallMs;
    this.calls = 0;
    this.startedAt = Date.now();
  }

  spend(now = Date.now()) {
    if (this.calls + 1 > this.maxCalls) throw new ToolError('budget', `run budget of ${this.maxCalls} tool calls exhausted`);
    if (now - this.startedAt > this.maxWallMs) throw new ToolError('budget', `run budget of ${this.maxWallMs} ms exhausted`);
    this.calls += 1;
  }

  get remaining() {
    return this.maxCalls - this.calls;
  }
}

/** Circuit breaker per host: five failures in a row opens the host for a minute. */
export class Breakers {
  constructor({ threshold = 5, cooldownMs = 60000 } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.state = new Map();
  }

  get(host) {
    return this.state.get(host) || { failures: 0, openUntil: 0 };
  }

  check(host, now = Date.now()) {
    const s = this.get(host);
    if (s.openUntil > now) {
      throw new ToolError('circuit_open', `${host} is in cooldown for ${Math.ceil((s.openUntil - now) / 1000)} s after repeated failures`, { host });
    }
  }

  record(host, ok, now = Date.now()) {
    const s = this.get(host);
    if (ok) {
      this.state.set(host, { failures: 0, openUntil: 0 });
      return;
    }
    s.failures += 1;
    if (s.failures >= this.threshold) {
      this.state.set(host, { failures: 0, openUntil: now + this.cooldownMs });
    } else {
      this.state.set(host, s);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Toolbox {
  /**
   * @param {object} opts
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {Budget} [opts.budget]
   * @param {Breakers} [opts.breakers]
   * @param {() => number} [opts.now]
   */
  constructor({ fetchImpl = globalThis.fetch, budget = new Budget(), breakers = new Breakers(), now = () => Date.now(), cacheTtlMs = 120000, cache = null } = {}) {
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl.bind(globalThis) : globalThis.fetch.bind(globalThis);
    this.budget = budget;
    this.breakers = breakers;
    this.now = now;
    this.cacheTtlMs = cacheTtlMs;
    // Pass a Map to share the cache between runs (the page does); the default is per-Toolbox.
    this.cache = cache || new Map();
    this.log = [];
  }

  /** Record of every call this run made, in order. */
  get calls() {
    return this.log;
  }

  async getJson(url, { host = new URL(url).host, ttlMs = this.cacheTtlMs, timeoutMs = 12000, retries = 2, label = '' } = {}) {
    const cached = this.cache.get(url);
    const started = this.now();
    if (cached && cached.expires > started) {
      this.log.push({ label, url, host, status: 'cache', attempts: 0, ms: 0, at: new Date(started).toISOString() });
      return { data: cached.data, meta: { url, host, status: 'cache', attempts: 0, ms: 0, cached: true, fetchedAt: new Date(cached.fetchedAt).toISOString() } };
    }

    try {
      this.breakers.check(host, started);
    } catch (err) {
      this.log.push({ label, url, host, status: err.kind, attempts: 0, ms: 0, at: new Date(this.now()).toISOString(), error: err.message });
      throw err;
    }
    let attempt = 0;
    let lastError = null;
    while (attempt <= retries) {
      attempt += 1;
      this.budget.spend(this.now());
      const t0 = this.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          signal: controller.signal,
          headers: { Accept: 'application/geo+json, application/json, application/ld+json, text/plain' },
          redirect: 'follow',
        });
        clearTimeout(timer);
        const ms = this.now() - t0;
        if (!res.ok) {
          const retryable = res.status === 429 || res.status >= 500;
          this.breakers.record(host, res.status < 500, this.now());
          if (retryable && attempt <= retries) {
            await sleep(350 * 2 ** (attempt - 1) + Math.random() * 250);
            continue;
          }
          throw new ToolError('http', `${host} answered ${res.status}`, { status: res.status, url });
        }
        const data = await res.json();
        this.breakers.record(host, true, this.now());
        this.cache.set(url, { data, fetchedAt: this.now(), expires: this.now() + ttlMs });
        this.log.push({ label, url, host, status: res.status, attempts: attempt, ms, at: new Date(this.now()).toISOString() });
        return { data, meta: { url, host, status: res.status, attempts: attempt, ms, cached: false, fetchedAt: new Date(this.now()).toISOString() } };
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
        const ms = this.now() - t0;
        if (err instanceof ToolError) {
          this.log.push({ label, url, host, status: err.kind, attempts: attempt, ms, at: new Date(this.now()).toISOString(), error: err.message });
          throw err;
        }
        const timedOut = err?.name === 'AbortError';
        this.breakers.record(host, false, this.now());
        this.log.push({ label, url, host, status: timedOut ? 'timeout' : 'network', attempts: attempt, ms, at: new Date(this.now()).toISOString(), error: String(err?.message || err) });
        if (attempt <= retries) {
          await sleep(350 * 2 ** (attempt - 1) + Math.random() * 250);
          continue;
        }
        throw new ToolError(timedOut ? 'timeout' : 'network', timedOut ? `${host} did not answer within ${timeoutMs} ms` : `could not reach ${host}: ${err?.message || err}`, { url });
      }
    }
    throw lastError instanceof ToolError ? lastError : new ToolError('network', String(lastError));
  }
}

// ------------------------------------------------------------------ sources

const NWS = 'https://api.weather.gov';

export const SOURCES = {
  observations: (station) => `${NWS}/stations/${station}/observations/latest`,
  taf: (location) => `${NWS}/products/types/TAF/locations/${location}/latest`,
  alerts: (lat, lon) => `${NWS}/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`,
};

/** Load the shipped airport/runway extract. Cached by the browser, never network-flaky. */
export async function loadAirports(fetchImpl = globalThis.fetch) {
  const url = new URL('app/data/airports.json', document.baseURI).href;
  const res = await fetchImpl(url);
  if (!res.ok) throw new ToolError('http', `airport data unavailable (${res.status})`);
  const data = await res.json();
  const byIdent = {};
  for (const [ident, a] of Object.entries(data.airports)) byIdent[ident] = a;
  return { source: data.source, airports: byIdent };
}
