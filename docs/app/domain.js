/**
 * Clearway — domain kernel.
 *
 * Pure functions only: no network, no DOM, no clock reads. Everything here is unit
 * tested under `tests/`, and every number that reaches a verdict can be traced back to
 * one of these functions with the inputs shown in the UI.
 *
 * Units are stated in the name of every value: Kt, Ft, Nm, Gal, C, InHg, Sec.
 */

// ------------------------------------------------------------------ severities

/** Severity lattice. The verdict is the worst severity present, joined by policy. */
export const SEVERITY = { ALLOW: 0, ADVISORY: 1, REVIEW: 2, DENY: 3 };

export const VERDICT_BY_SEVERITY = ['CLEARED', 'CONDITIONAL', 'HOLD', 'DENIED'];

/** Map findings to a verdict. DENY wins, then REVIEW, then ADVISORY. */
export function computeVerdict(findings) {
  let worst = 0;
  for (const f of findings) {
    const s = SEVERITY[f.severity];
    if (s === undefined) throw new Error(`unknown severity: ${f.severity}`);
    if (s > worst) worst = s;
  }
  const blocking = findings.filter((f) => f.severity === 'DENY').map((f) => f.code);
  const review = findings.filter((f) => f.severity === 'REVIEW').map((f) => f.code);
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').map((f) => f.code);
  return {
    level: VERDICT_BY_SEVERITY[worst],
    severity: worst,
    blocking,
    review,
    advisory,
  };
}

/** True when the verdict forbids departure (as opposed to asking for more evidence). */
export function isBlocking(verdict) {
  return verdict.level === 'DENIED';
}

// ------------------------------------------------------------------ geometry

const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

/** Great-circle distance in nautical miles between two {lat, lon} points. */
export function greatCircleNm(a, b) {
  const R_NM = 3440.065;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial great-circle course in degrees true. */
export function initialBearingDeg(a, b) {
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Resolve a wind into head/tail and crosswind components for a runway heading.
 * A positive headwind is on the nose; a negative headwind is a tailwind.
 */
export function windComponents(windDirDeg, windSpeedKt, runwayHeadingDeg) {
  if (windSpeedKt === 0) return { headwindKt: 0, crosswindKt: 0, fromLeft: false };
  const delta = toRad(((windDirDeg - runwayHeadingDeg + 540) % 360) - 180);
  const headwindKt = windSpeedKt * Math.cos(delta);
  const crosswindKt = Math.abs(windSpeedKt * Math.sin(delta));
  return { headwindKt, crosswindKt, fromLeft: Math.sin(delta) < 0 };
}

// ------------------------------------------------------------------ atmosphere

/** ISA temperature in Celsius at an elevation. */
export function isaTempC(elevationFt) {
  return 15 - 1.98 * (elevationFt / 1000);
}

/** Pressure altitude in feet from field elevation and an altimeter setting. */
export function pressureAltitudeFt(elevationFt, altimeterInHg) {
  return elevationFt + (29.92 - altimeterInHg) * 1000;
}

/**
 * Density altitude in feet. Standard approximation: 120 ft per degree Celsius above ISA.
 * Accurate to roughly ±100 ft in the range this app uses; stated as a limitation.
 */
export function densityAltitudeFt({ elevationFt, altimeterInHg, tempC }) {
  const pa = pressureAltitudeFt(elevationFt, altimeterInHg);
  return pa + 120 * (tempC - isaTempC(pa));
}

const SURFACE_FACTOR = { ASP: 1.0, 'ASP-G': 1.0, 'ASPH-G': 1.0, 'ASPH-CONC-G': 1.0, CON: 1.0, 'CON-G': 1.0, PEM: 1.0, ASPH: 1.0, GRE: 1.25, GRS: 1.3, TURF: 1.45, DIRT: 1.6, GRAVEL: 1.35 };

/** Read the surface penalty for a runway surface string; unknown surfaces are penalised. */
export function surfaceFactor(surface) {
  if (!surface) return 1.5;
  const key = String(surface).toUpperCase().trim();
  if (SURFACE_FACTOR[key] !== undefined) return SURFACE_FACTOR[key];
  if (key.startsWith('ASP') || key.startsWith('CON') || key.startsWith('PEM')) return 1.0;
  return 1.5;
}

/**
 * Takeoff ground roll, in feet, from a sea-level ISA reference roll.
 *
 * Scaling (documented in the Method page and in policy-pack.json):
 *   +10 % per 1 000 ft of density altitude, weight ratio squared, −1.5 % per knot of
 *   headwind, surface factor, +policy.takeoffMargin for the obstacle/technique margin.
 * This is a transparent engineering approximation for screening, NOT an AFM/POH figure.
 */
export function takeoffDistanceFt({ baseRollFt, densityAltitudeFt: da, weightRatio, headwindKt = 0, surface, policy }) {
  const daFactor = 1 + 0.10 * (da / 1000);
  const weightFactor = weightRatio ** 2;
  const windFactor = Math.max(0.7, 1 - 0.015 * headwindKt);
  const raw = baseRollFt * daFactor * weightFactor * windFactor * surfaceFactor(surface);
  const withMargin = raw * (1 + (policy?.takeoffMargin ?? 0));
  return {
    groundRollFt: raw,
    requiredFt: withMargin,
    factors: { daFactor, weightFactor, windFactor, surface: surfaceFactor(surface) },
  };
}

/**
 * Landing ground roll, in feet. Landing distance is far less density-altitude sensitive
 * than takeoff; the same weight and wind scaling is used with a separate reference roll.
 */
export function landingDistanceFt({ baseRollFt, densityAltitudeFt: da, weightRatio, headwindKt = 0, surface, policy }) {
  const daFactor = 1 + 0.04 * (da / 1000);
  const weightFactor = weightRatio;
  const windFactor = Math.max(0.7, 1 - 0.02 * headwindKt);
  const raw = baseRollFt * daFactor * weightFactor * windFactor * surfaceFactor(surface);
  const withMargin = raw * (1 + (policy?.landingMargin ?? 0));
  return { groundRollFt: raw, requiredFt: withMargin, factors: { daFactor, weightFactor, windFactor, surface: surfaceFactor(surface) } };
}

// ------------------------------------------------------------------ fuel

/**
 * Fuel plan for a single leg with an alternate.
 *
 * Ground speed uses the along-track wind component computed from each end's reported wind
 * and the route course — an approximation, not a winds-aloft forecast, and labelled as such.
 */
export function fuelPlan({ distanceNm, cruiseTasKt, headwindKt = 0, burnGph, alternateDistanceNm = 0, reserveMin, taxiMin, usableGal }) {
  const groundSpeedKt = Math.max(60, cruiseTasKt + headwindKt);
  const tripHours = distanceNm / groundSpeedKt;
  const alternateHours = alternateDistanceNm / groundSpeedKt;
  const tripGal = tripHours * burnGph;
  const alternateGal = alternateHours * burnGph;
  const reserveGal = (reserveMin / 60) * burnGph;
  const taxiGal = (taxiMin / 60) * burnGph;
  const requiredGal = tripGal + alternateGal + reserveGal + taxiGal;
  const marginGal = usableGal - requiredGal;
  return {
    groundSpeedKt,
    tripHours,
    tripGal,
    alternateGal,
    reserveGal,
    taxiGal,
    requiredGal,
    marginGal,
    marginFraction: requiredGal > 0 ? marginGal / requiredGal : 0,
    enduranceHours: usableGal / burnGph,
  };
}

// ------------------------------------------------------------------ time

/**
 * Convert a wall-clock local time in an IANA zone ("2026-12-12T17:30") to a UTC Date.
 * Uses Intl so no timezone database is shipped.
 */
export function zonedToUtc(localIso, timeZone) {
  const naive = Date.parse(localIso + 'Z'); // treat the wall clock as if it were UTC
  if (Number.isNaN(naive)) throw new Error(`bad local time: ${localIso}`);
  for (let guess = naive - 14 * 3600e3; guess <= naive + 14 * 3600e3; guess += 15 * 60e3) {
    if (zoneOffsetMinutes(new Date(guess), timeZone) === (naive - guess) / 60e3) return new Date(guess);
  }
  // fall back to a single pass (rare DST edge)
  const off = zoneOffsetMinutes(new Date(naive), timeZone);
  return new Date(naive - off * 60e3);
}

/** Offset of a zone at an instant, in minutes east of UTC (PST = -480). */
export function zoneOffsetMinutes(date, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return (asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60e3;
}

/** Local wall clock in a zone, as "YYYY-MM-DD HH:MM". */
export function formatInZone(date, timeZone, opts = {}) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
    ...opts,
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

/**
 * The next 09:00 wall clock in a zone at or after `instant` — used when a desk opens after
 * dark and files the first morning departure. Kept here (and tested) because a wrong day
 * silently pushes a mission outside the forecast window.
 */
export function nextLocalMorning(instant, timeZone, hour = 9) {
  const stamp = `${String(hour).padStart(2, '0')}:00`;
  const todayStr = formatInZone(instant, timeZone).slice(0, 10);
  const today = zonedToUtc(`${todayStr}T${stamp}`, timeZone);
  if (today.getTime() > instant.getTime()) return today;
  const noonUtc = new Date(`${todayStr}T12:00:00Z`);
  const nextStr = new Date(noonUtc.getTime() + 86400000).toISOString().slice(0, 10);
  return zonedToUtc(`${nextStr}T${stamp}`, timeZone);
}

/** Minutes between two instants (b - a). */
export function minutesBetween(a, b) {
  return (b.getTime() - a.getTime()) / 60e3;
}

// ------------------------------------------------------------------ sun

/**
 * Sunrise and sunset (UTC Date) for the calendar date of `dateUtc` at lat/lon.
 *
 * NOAA low-precision solar position; ±3 minutes, which is why every night-time
 * decision also carries a 15-minute buffer before it is treated as night.
 */
export function solarEvents(dateUtc, lat, lon) {
  const d = new Date(Date.UTC(dateUtc.getUTCFullYear(), dateUtc.getUTCMonth(), dateUtc.getUTCDate(), 12));
  const jd = d.getTime() / 86400e3 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.460 + 0.9856474 * n) % 360;
  const g = toRad((357.528 + 0.9856003 * n) % 360);
  const lambda = toRad(L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g));
  const eps = toRad(23.439 - 0.0000004 * n);
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const alpha = toDeg(Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)));
  let eotDeg = L - alpha;
  while (eotDeg > 180) eotDeg -= 360;
  while (eotDeg < -180) eotDeg += 360;

  const φ = toRad(lat);
  const h0 = toRad(-0.833);
  const cosH = (Math.sin(h0) - Math.sin(φ) * Math.sin(decl)) / (Math.cos(φ) * Math.cos(decl));
  if (cosH > 1) return { polar: 'night', sunrise: null, sunset: null };
  if (cosH < -1) return { polar: 'day', sunrise: null, sunset: null };
  const H = toDeg(Math.acos(cosH));

  const noonUtcHours = 12 - eotDeg / 15 - lon / 15;
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const toDate = (hours) => new Date(base + hours * 3600e3);
  return {
    polar: null,
    sunrise: toDate(noonUtcHours - H / 15),
    sunset: toDate(noonUtcHours + H / 15),
    solarNoon: toDate(noonUtcHours),
    declinationDeg: toDeg(decl),
  };
}

/** True when `instant` is night (between sunset and sunrise, both with a buffer). */
export function isNight(instant, lat, lon, bufferMin = 15) {
  const ev = solarEvents(instant, lat, lon);
  if (ev.polar === 'night') return true;
  if (ev.polar === 'day') return false;
  const t = instant.getTime();
  const buf = bufferMin * 60e3;
  // Sunset may fall on this UTC date; sunrise belongs to this date's morning.
  return t > ev.sunset.getTime() - buf || t < ev.sunrise.getTime() + buf;
}

// ------------------------------------------------------------------ weather decode

/** Meters to statute miles, rounded the way aviation weather is spoken. */
export function metersToSm(m) {
  if (m === null || m === undefined) return null;
  return m / 1609.344;
}

/** Flight category from visibility (SM) and ceiling (ft AGL), FAA thresholds. */
export function flightCategory(visibilitySm, ceilingFt) {
  if (visibilitySm === null || visibilitySm === undefined) return 'UNKNOWN';
  const vis = visibilitySm;
  const cig = ceilingFt === null || ceilingFt === undefined ? Infinity : ceilingFt;
  if (vis < 1 || cig < 500) return 'LIFR';
  if (vis < 3 || cig < 1000) return 'IFR';
  if (vis <= 5 || cig <= 3000) return 'MVFR';
  return 'VFR';
}

/**
 * Ceiling from NWS cloudLayers: the lowest broken/overcast/vertical-visibility layer.
 * Returns feet; null when there is no ceiling (clear, few, scattered only).
 */
export function ceilingFromLayers(layers) {
  let best = null;
  for (const layer of layers || []) {
    const amount = String(layer.amount || '').toUpperCase();
    if (!['BKN', 'OVC', 'VV'].includes(amount)) continue;
    const base = layer.base?.value;
    if (base === null || base === undefined) continue;
    const ft = base * 3.28084;
    if (best === null || ft < best) best = ft;
  }
  return best;
}

/**
 * Normalise a NWS observation into the shape the agents reason about.
 * Every field carries the NWS quality-control flag; a field with QC "Z" is missing
 * and must travel as null rather than as a zero, which is what keeps an outage from
 * turning into a pass.
 */
export function normaliseObservation(obs, stationId) {
  const p = obs?.properties || {};
  const qc = (f) => f?.qualityControl ?? null;
  const val = (f) => (qc(f) === 'Z' ? null : f?.value ?? null);
  const windSpeedKt = kt(val(p.windSpeed), p.windSpeed?.unitCode);
  const gustKt = kt(val(p.windGust), p.windGust?.unitCode);
  const visibilitySm = metersToSm(val(p.visibility));
  const layers = (p.cloudLayers || []).map((l) => ({ amount: l.amount, base: l.base }));
  const ceilingFt = ceilingFromLayers(layers);
  const tempC = val(p.temperature);
  const altimeterInHg = hpaToInHg(val(p.barometricPressure));
  return {
    stationId,
    observedAt: p.timestamp ? new Date(p.timestamp) : null,
    textDescription: p.textDescription || '',
    windDirectionDeg: val(p.windDirection),
    windSpeedKt,
    gustKt,
    visibilitySm,
    ceilingFt,
    layers,
    tempC,
    dewpointC: val(p.dewpoint),
    altimeterInHg,
    flightCategory: flightCategory(visibilitySm, ceilingFt),
    qc: {
      wind: qc(p.windSpeed),
      visibility: qc(p.visibility),
      temperature: qc(p.temperature),
      pressure: qc(p.barometricPressure),
      clouds: (p.cloudLayers || []).length ? 'present' : 'none-reported',
    },
    rawMessage: p.rawMessage || '',
  };
}

function kt(value, unitCode) {
  if (value === null || value === undefined) return null;
  if (unitCode === 'wmoUnit:km_h-1') return value / 1.852;
  if (unitCode === 'wmoUnit:m_s-1') return value * 1.94384;
  if (unitCode === 'wmoUnit:mi_h-1') return value * 0.868976;
  return value;
}

function hpaToInHg(pa) {
  if (pa === null || pa === undefined) return null;
  const hpa = pa / 100;
  return hpa * 0.0295299830714;
}

// ------------------------------------------------------------------ TAF

/**
 * Parse a raw TAF into forecast periods, then answer "what does the forecast say at
 * time T". Handles the group types this app needs: wind (dddffKT / VRB / G), visibility
 * (P6SM, 6SM, 1/2SM), cloud layers, -RA-style weather, and TEMPO/BECMG/FM changes.
 *
 * Returns { issuedAt, periods: [{type, from, to, wind, visibilitySm, ceilingFt, weather}] }.
 * Anything it cannot read is left null and surfaces as REVIEW, never as a pass.
 */
export function parseTaf(rawText, { reference = new Date() } = {}) {
  if (!rawText) return { periods: [], unparsed: ['empty TAF'] };
  const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean);
  const headerLine = lines.find((l) => /^TAF\b/.test(l) && /Z\b/.test(l)) || lines.find((l) => /K[A-Z]{3} \d{6}Z/.test(l));
  const body = lines.filter((l) => !/^TAF$/.test(l) && !/^(FT|TAF[A-Z]{3})/.test(l)).join(' ');
  const unparsed = [];

  const periods = [];
  let current = null;
  let issuedAt = null;

  /** Build a UTC date from a TAF day/hour group, nearest to the reference instant. */
  const dh = (dd, hh, mm = 0) => {
    const ref = reference instanceof Date && !Number.isNaN(reference.getTime()) ? reference : new Date();
    const year = ref.getUTCFullYear();
    const month = ref.getUTCMonth();
    const day = +dd;
    let best = null;
    for (const m of [month - 1, month, month + 1]) {
      const candidate = new Date(Date.UTC(year, m, day, +hh, +mm));
      if (Number.isNaN(candidate.getTime())) continue;
      if (candidate.getUTCDate() !== day) continue;
      const dist = Math.abs(candidate.getTime() - ref.getTime());
      if (!best || dist < best.dist) best = { date: candidate, dist };
    }
    return best ? best.date : null;
  };

  // Issuance: "KBFI 120520Z 1206/1306 ..."
  const head = body.match(/([A-Z]{4})\s+(\d{2})(\d{2})(\d{2})Z\s+(\d{2})(\d{2})\/(\d{2})(\d{2})/);
  let validity = null;
  if (head) {
    issuedAt = dh(head[2], head[3], head[4]);
    validity = { from: dh(head[5], head[6], 0), to: dh(head[7], head[8], 0) };
  } else if (headerLine) {
    unparsed.push('TAF validity header not recognised');
  }

  const tokens = body.replace(/=+\s*$/, '').trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const fm = t.match(/^FM(\d{2})(\d{2})(\d{2})$/);
    if (fm) {
      current = { type: 'FM', from: dh(fm[1], fm[2], fm[3]), to: null, wind: null, visibilitySm: null, ceilingFt: null, weather: [] };
      periods.push(current);
      continue;
    }
    if (t === 'TEMPO' || t === 'BECMG' || t === 'PROB30' || t === 'PROB40') {
      const next = tokens[i + 1] || '';
      let type = t;
      let idx = i + 1;
      if (t.startsWith('PROB') && (next === 'TEMPO' || next === 'BECMG')) {
        type = `${t}/${next}`;
        idx = i + 2;
      }
      const range = (tokens[idx] || '').match(/^(\d{2})(\d{2})\/(\d{2})(\d{2})$/);
      current = { type, from: range ? dh(range[1], range[2], 0) : null, to: range ? dh(range[3], range[4], 0) : null, wind: null, visibilitySm: null, ceilingFt: null, weather: [], partial: type.includes('BECMG') || type.includes('TEMPO') };
      periods.push(current);
      i = idx;
      continue;
    }
    if (!current) {
      current = { type: 'BASE', from: validity?.from ?? null, to: null, wind: null, visibilitySm: null, ceilingFt: null, weather: [] };
      periods.push(current);
    }
    if (/^\d{3}\d{2}(G\d{2,3})?KT$/.test(t) || /^VRB\d{2}(G\d{2,3})?KT$/.test(t)) {
      const g = t.match(/^(\d{3}|VRB)(\d{2})(?:G(\d{2,3}))?KT$/);
      current.wind = { directionDeg: g[1] === 'VRB' ? null : +g[1], speedKt: +g[2], gustKt: g[3] ? +g[3] : null };
      continue;
    }
    if (/^P?6SM$/.test(t)) { current.visibilitySm = 6; continue; }
    if (/^\d{1,2}SM$/.test(t)) { current.visibilitySm = +t.replace('SM', ''); continue; }
    if (/^\d\/\dSM$/.test(t)) { const [a, b] = t.replace('SM', '').split('/'); current.visibilitySm = +a / +b; continue; }
    if (/^(FEW|SCT|BKN|OVC|VV)\d{3}/.test(t)) {
      const m = t.match(/^(FEW|SCT|BKN|OVC|VV)(\d{3})/);
      const ft = +m[2] * 100;
      if (['BKN', 'OVC', 'VV'].includes(m[1])) {
        current.ceilingFt = current.ceilingFt === null ? ft : Math.min(current.ceilingFt, ft);
      }
      continue;
    }
    if (/^(\+|-)?(RA|SN|DZ|SH|TS|GR|PL|FZRA|FZDZ|FG|BR|HZ|VCSH)/.test(t)) {
      current.weather.push(t);
      continue;
    }
    if (/^(NOSIG|CAVOK|SKC|CLR|NSC|RMK)$/.test(t)) { if (t === 'CAVOK') { current.visibilitySm = 6.2; current.ceilingFt = null; } continue; }
    if (/^[A-Z]{2,6}$/.test(t) || /^\d+$/.test(t)) { unparsed.push(t); continue; }
  }

  return { issuedAt, validity, periods, unparsed: unparsed.slice(0, 8) };
}

/**
 * The forecast in force at `instant`, merging the base period with any TEMPO/BECMG
 * group whose window contains it. Returns null when no period covers the instant.
 */
export function forecastAt(taf, instant) {
  if (!taf || !taf.periods?.length) return null;
  const t = instant.getTime();
  const covering = taf.periods.filter((p) => {
    if (!p.from) return p.type === 'BASE';
    const from = p.from.getTime();
    const to = p.to ? p.to.getTime() : taf.validity?.to?.getTime() ?? Infinity;
    return from <= t && t < to;
  });
  if (!covering.length) return null;
  const base = covering.filter((p) => p.type === 'FM' || p.type === 'BASE').pop();
  const tempo = covering.filter((p) => p.type !== 'FM' && p.type !== 'BASE');
  const merged = {
    wind: base?.wind ?? null,
    visibilitySm: base?.visibilitySm ?? null,
    ceilingFt: base?.ceilingFt ?? null,
    weather: [...(base?.weather || [])],
    tempo: tempo.map((p) => ({ type: p.type, visibilitySm: p.visibilitySm, ceilingFt: p.ceilingFt, weather: p.weather })),
  };
  for (const p of tempo) {
    if (p.visibilitySm !== null && (merged.visibilitySm === null || p.visibilitySm < merged.visibilitySm)) merged.visibilitySm = p.visibilitySm;
    if (p.ceilingFt !== null && (merged.ceilingFt === null || p.ceilingFt < merged.ceilingFt)) merged.ceilingFt = p.ceilingFt;
  }
  return merged;
}

// ------------------------------------------------------------------ misc

/** Round for display without changing the stored value. */
export function round(v, digits = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return v;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** Stable JSON with sorted keys, used for trace hashing. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}
