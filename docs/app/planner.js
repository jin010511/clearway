/**
 * Clearway — release path planner.
 *
 * The release desk does two things a bare policy engine cannot: it refuses, and it says what
 * would have to change for the release to go. `planReleasePath` reads a finished run and
 * returns the smallest set of moves — a filed change, a record change, or a wait on a named
 * source — that would remove each finding, plus a *projected* verdict if every move is taken.
 *
 * Two rules keep it honest:
 *   - a move is only offered when the arithmetic is in the run's own numbers (fuel plan, takeoff
 *     factors, TAF periods), never as a guess at what a source might say later;
 *   - the projection is labelled as a projection and is not a verdict. The verdict is only ever
 *     produced by `computeVerdict` over findings from a real run, so the desk cannot "clear" a
 *     flight by planning.
 *
 * Deterministic: same run in, same moves out. That is what lets the path sit inside the hashed
 * trace and be re-read by an auditor.
 */

import { forecastAt, solarEvents, formatInZone, round } from './domain.js';

const MIN = 60e3;

const ceilTo = (v, step) => Math.ceil(v / step) * step;
const floorTo = (v, step) => Math.floor(v / step) * step;

/** The two minima for this operation. */
function minima(policy, operation) {
  return {
    vis: policy.limits.minVisibilitySm?.[operation] ?? 1,
    ceiling: policy.limits.minCeilingFt?.[operation] ?? 500,
  };
}

/** How long until NWS is expected to refresh an hourly product. */
function minutesToNextHour(now) {
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  next.setUTCHours(next.getUTCHours() + 1);
  return Math.max(1, Math.round((next - now) / MIN));
}

/**
 * Find the first departure time in the next `horizonH` hours whose TAF groups satisfy the minima
 * at both ends and carry no convective weather. Returns null when the forecast in hand never does.
 */
function firstWorkableDeparture({ originTaf, destinationTaf, eteMin, from, horizonH = 24, minimaAt }) {
  const stepMin = 15;
  const maxSteps = Math.round((horizonH * 60) / stepMin);
  for (let i = 1; i <= maxSteps; i++) {
    const etd = new Date(from.getTime() + i * stepMin * MIN);
    const eta = new Date(etd.getTime() + eteMin * MIN);
    const a = originTaf ? forecastAt(originTaf, etd) : null;
    const b = destinationTaf ? forecastAt(destinationTaf, eta) : null;
    if (!a || !b) continue;
    const bad = (f) => f.visibilitySm === null
      || f.visibilitySm < minimaAt.vis
      || (f.ceilingFt !== null && f.ceilingFt < minimaAt.ceiling)
      || (f.weather || []).some((w) => /TS|GR|FZRA|SQ/.test(w))
      || (f.tempo || []).some((t) => (t.weather || []).some((w) => /TS|GR|FZRA|SQ/.test(w)));
    if (!bad(a) && !bad(b)) return { etd, eta, origin: a, destination: b };
  }
  return null;
}

/**
 * @param {object} args
 * @param {object} args.mission  the mission as filed
 * @param {object} args.airports airport extract
 * @param {object} args.policy   policy pack
 * @param {object} args.operator operator records (with the toggled defect list)
 * @param {object} args.results  agent results from the run
 * @param {Array}  args.findings findings from the run
 * @param {object} args.verdict  the run's verdict
 * @param {Date}   args.now      desk clock
 * @param {string} args.timeZone operator timezone
 */
export function planReleasePath({ mission, airports, policy, operator, results, findings, verdict, now, timeZone = 'America/Los_Angeles' }) {
  const aircraft = operator.aircraft.find((a) => a.tail === mission.tail) || operator.aircraft[0];
  const limits = policy.limits;
  const min = minima(policy, mission.operation);
  const fuel = results?.fuel?.data;
  const perf = results?.performance?.data;
  const route = results?.route?.data;
  const crew = results?.crew?.data;
  const tafs = results?.forecast?.data?.tafs || {};
  const stair = airports[mission.destination];
  const local = (d) => formatInZone(d, timeZone).slice(11);

  const moves = [];
  const waitHits = [];
  const seen = new Set();
  const push = (move) => {
    const key = `${move.code}:${move.action?.type ?? move.code}:${move.action?.value ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    moves.push(move);
  };

  const fuelTarget = () => {
    if (!fuel) return null;
    const want = ceilTo(fuel.requiredGal * (1 + Math.max(0.1, limits.fuelMarginWarnFraction)), 5);
    const cap = aircraft.usableFuelGal ?? 332;
    return Math.min(cap, Math.max(want, Math.ceil(fuel.requiredGal)));
  };

  const cargoFor = (maxWeightLb) => {
    if (!Number.isFinite(maxWeightLb)) return null;
    const fuelWeight = mission.fuelOnBoardGal * 6.7;
    const room = maxWeightLb - aircraft.emptyLb - 200 - fuelWeight - (limits.weightBufferLb ?? 0);
    return Math.max(0, floorTo(room, 50));
  };

  for (const f of findings) {
    switch (f.code) {
      case 'FUEL_INSUFFICIENT':
      case 'FUEL_MARGIN_LOW': {
        const target = fuelTarget();
        if (target !== null) {
          push({
            code: f.code, severity: f.severity, effect: 'clears',
            title: `Load ${target} gal (${target - mission.fuelOnBoardGal >= 0 ? '+' : ''}${target - mission.fuelOnBoardGal} gal)`,
            detail: `The plan needs ${round(fuel.requiredGal, 1)} gal; ${Math.round(limits.fuelMarginWarnFraction * 100)} % margin on top gives ${target} gal${target >= (aircraft.usableFuelGal ?? 332) ? ' (tank limit)' : ''}.`,
            action: { type: 'fuel', value: target, label: `${target} gal fuel on board` },
          });
        }
        break;
      }
      case 'OVERWEIGHT': {
        const cargo = cargoFor(aircraft.maxTakeoffLb);
        if (cargo !== null && cargo < mission.cargoLb) {
          push({
            code: f.code, severity: f.severity, effect: 'clears',
            title: `Cut cargo to ${cargo} lb`,
            detail: `${aircraft.maxTakeoffLb.toLocaleString('en-US')} lb MTOW less a ${limits.weightBufferLb} lb policy buffer, after empty weight, crew and ${mission.fuelOnBoardGal} gal of fuel.`,
            action: { type: 'cargo', value: cargo, label: `${cargo} lb cargo` },
          });
        }
        break;
      }
      case 'RWY_TOO_SHORT_TAKEOFF': {
        const t = perf?.takeoff;
        if (t?.factors && t.usableFt) {
          const { daFactor, windFactor, surface } = t.factors;
          const base = aircraft.takeoffReferenceRollFt * daFactor * windFactor * surface * (1 + (limits.takeoffMargin ?? 0));
          const ratio = Math.sqrt(t.usableFt / base);
          const cargo = cargoFor(Math.min(aircraft.maxTakeoffLb, ratio * aircraft.maxTakeoffLb));
          if (cargo !== null && cargo < mission.cargoLb) {
            push({
              code: f.code, severity: f.severity, effect: 'clears',
              title: `Cut cargo to ${cargo} lb to fit ${Math.round(t.usableFt).toLocaleString('en-US')} ft`,
              detail: `Weight scales takeoff roll with its square: at ${cargo} lb the roll fits the usable runway with the policy margin. Cargo is the only filed lever that moves weight.`,
              action: { type: 'cargo', value: cargo, label: `${cargo} lb cargo` },
            });
          }
        }
        break;
      }
      case 'RWY_TOO_SHORT_LANDING': {
        const l = perf?.landing;
        if (l?.factors && l.usableFt) {
          const { daFactor, windFactor, surface } = l.factors;
          const base = aircraft.landingReferenceRollFt * daFactor * windFactor * surface * (1 + (limits.landingMargin ?? 0));
          const ratio = l.usableFt / base;
          const cargo = cargoFor(Math.min(aircraft.maxLandingLb, ratio * aircraft.maxLandingLb));
          if (cargo !== null && cargo < mission.cargoLb) {
            push({
              code: f.code, severity: f.severity, effect: 'clears',
              title: `Cut cargo to ${cargo} lb to land in ${Math.round(l.usableFt).toLocaleString('en-US')} ft`,
              detail: `Landing roll scales linearly with weight here; ${cargo} lb of cargo puts the roll inside the usable runway with the margin applied.`,
              action: { type: 'cargo', value: cargo, label: `${cargo} lb cargo` },
            });
          }
        }
        break;
      }
      case 'ETD_IN_PAST':
      case 'FCST_VIS_BELOW':
      case 'FCST_CEILING_BELOW':
      case 'FCST_CONVECTIVE':
      case 'HAZARD_ACTIVE': {
        const ete = route?.eteMin ?? 60;
        const when = firstWorkableDeparture({
          originTaf: tafs.origin, destinationTaf: tafs.destination, eteMin: ete,
          from: now > mission.etd ? now : mission.etd, minimaAt: min,
        });
        if (when) {
          push({
            code: f.code, severity: f.severity, effect: 'clears',
            title: `Move departure to ${local(when.etd)}`,
            detail: `The TAF in hand is inside the minima at ${local(when.etd)} departure and ${local(when.eta)} arrival (${round(when.origin.visibilitySm, 1)} SM / ${when.destination.ceilingFt ? `${Math.round(when.destination.ceilingFt).toLocaleString('en-US')} ft` : 'no ceiling'} at the far end). Forecast, not observation — confirm with a new run.`,
            action: { type: 'etd', value: when.etd.toISOString(), label: `${local(when.etd)} local departure` },
          });
        } else {
          push({
            code: f.code, severity: f.severity, effect: 'none',
            title: 'No workable window in the TAF in hand',
            detail: `The next 24 h of forecast never gives ${min.vis} SM and ${min.ceiling} ft at both ends without convective weather. A later TAF may differ; the desk will not invent one.`,
            action: null,
            needs: 'forecast',
          });
        }
        break;
      }
      case 'NIGHT_CURRENCY': {
        if (!stair || !route) break;
        // Land in daylight instead: sunset at the destination on the arrival day, less the ETE.
        let candidate = null;
        for (let d = 0; d <= 2 && !candidate; d++) {
          const probe = new Date(now.getTime() + d * 24 * 3600e3);
          const solar = solarEvents(probe, stair.lat, stair.lon);
          if (!solar?.sunset) continue;
          const etd = new Date(solar.sunset.getTime() - (route.eteMin + 45) * MIN);
          if (etd.getTime() > now.getTime() + 20 * MIN) candidate = etd;
        }
        if (candidate) {
          push({
            code: f.code, severity: f.severity, effect: 'clears',
            title: `Land before sunset: depart ${local(candidate)}`,
            detail: `Arrival ${45} min before the computed sunset at ${mission.destination} keeps the landing in daylight, where the ${limits.nightLandingsRequired}-landing currency does not apply.`,
            action: { type: 'etd', value: candidate.toISOString(), label: `${local(candidate)} local departure` },
          });
        }
        push({
          code: f.code, severity: f.severity, effect: 'clears',
          title: `Or log ${limits.nightLandingsRequired} night landings in 90 days`,
          detail: 'A record change, not a filed one: it belongs to the pilot, so the desk shows it and does not apply it silently.',
          action: { type: 'nightLandings', value: limits.nightLandingsRequired, label: `${limits.nightLandingsRequired} night landings / 90 d` },
        });
        break;
      }
      case 'DEFECT_NOGO':
      case 'MEL_EXPIRED': {
        const id = String(f.message).split(' ')[0];
        push({
          code: f.code, severity: f.severity, effect: 'clears',
          title: `Clear ${id} from the record`,
          detail: 'In the demo the defect list is the operator record, so clearing it here models maintenance signing the item off. The desk only re-runs after the record changes.',
          action: { type: 'defect', value: id, label: `${id} cleared` },
        });
        break;
      }
      case 'DUTY_EXCEEDED':
      case 'REST_SHORT':
      case 'MEDICAL_EXPIRED':
      case 'AIRWORTHINESS_EXPIRED': {
        push({
          code: f.code, severity: f.severity, effect: 'none',
          title: 'A crew or airframe record has to change',
          detail: 'No filed field clears this one. It needs a different crew or aircraft, or the record corrected — the desk refuses to plan around a record it cannot see.',
          action: null,
          needs: 'record',
        });
        break;
      }
      case 'WX_OBS_UNAVAILABLE':
      case 'WX_OBS_STALE':
      case 'WX_OBS_UNDATED':
      case 'WX_VIS_UNKNOWN':
      case 'WX_WIND_UNKNOWN':
      case 'WX_TEMP_UNKNOWN':
      case 'WX_ALTIMETER_UNKNOWN':
      case 'TAF_UNAVAILABLE':
      case 'TAF_STALE':
      case 'TAF_ETD_UNCOVERED':
      case 'FCST_VIS_UNKNOWN':
      case 'XWIND_UNKNOWN':
      case 'PERF_UNVERIFIED':
      case 'HAZARD_UNAVAILABLE':
      case 'RWY_DATA_MISSING':
      case 'RWY_HEADING_UNKNOWN':
      case 'ROUTE_FIELD_MISSING':
      case 'WEATHEROBS_FAILED':
      case 'FORECAST_FAILED':
      case 'RUNWAY_FAILED':
      case 'PERFORMANCE_FAILED':
      case 'FUEL_FAILED':
      case 'CREW_FAILED':
      case 'AIRCRAFT_FAILED':
      case 'HAZARD_FAILED':
      case 'ROUTE_FAILED':
      case 'PRECEDENT_FAILED':
      case 'PRECEDENT_MODEL_UNAVAILABLE': {
        const wait = minutesToNextHour(now);
        waitHits.push({
          code: f.code, severity: f.severity, subject: f.subject ?? null,
          taf: f.code.startsWith('TAF') || f.code.startsWith('FCST'), waitMin: wait,
        });
        break;
      }
      case 'ALTN_FAR': {
        if (!stair) break;
        const near = Object.values(airports)
          .filter((a) => a.ident !== mission.destination && a.ident !== mission.origin)
          .map((a) => ({ ident: a.ident, nm: distanceApprox(stair, a) }))
          .filter((a) => a.nm <= 60)
          .sort((x, y) => x.nm - y.nm)[0];
        if (near) {
          push({
            code: f.code, severity: f.severity, effect: 'clears',
            title: `File ${near.ident} as the alternate (${Math.round(near.nm)} nm)`,
            detail: `The pack plans fuel for an alternate within 60 nm of destination. ${near.ident} is inside that ring and publishes the same open feeds.`,
            action: { type: 'alternate', value: near.ident, label: `${near.ident} alternate` },
          });
        }
        break;
      }
      default:
        break;
    }
  }

  // Waits are merged per station and product: three missing fields at one airport are one wait,
  // not three identical cards. The card names the codes it covers.
  const grouped = new Map();
  for (const w of waitHits) {
    const key2 = `${w.taf ? 'taf' : 'obs'}|${w.subject ?? 'desk'}`;
    const g = grouped.get(key2) || { ...w, codes: [] };
    g.codes.push(w.code);
    g.waitMin = Math.min(g.waitMin, w.waitMin);
    grouped.set(key2, g);
  }
  for (const g of grouped.values()) {
    const station = g.subject ? `${g.subject} ` : '';
    moves.push({
      code: g.codes[0], codes: g.codes, severity: g.severity, effect: 'waits', subject: g.subject,
      title: g.taf ? `Wait for the next ${station}TAF` : `Wait for the next ${station}observation (about ${g.waitMin} min)`,
      detail: g.taf
        ? `${g.codes.join(', ')} cannot be checked without a readable forecast. TAF products are issued every 6 h at most stations; until then the desk cannot sign on a forecast it does not have.`
        : `${g.codes.join(', ')} stay unverified until the station reports again in about ${g.waitMin} min. That is the correct answer for a missing field, not a pass — a blank is what a rushed release signs by mistake.`,
      action: null,
      needs: 'source',
      waitMin: g.waitMin,
    });
  }

  // Findings whose move removes them. A move that only waits does not remove a finding yet.
  const addressed = new Set(moves.filter((m) => m.effect === 'clears' && m.action).map((m) => m.code));
  const blocking = findings.filter((f) => f.severity === 'DENY');
  const review = findings.filter((f) => f.severity === 'REVIEW');
  const advisory = findings.filter((f) => f.severity === 'ADVISORY');

  const leftBlocking = blocking.filter((f) => !addressed.has(f.code));
  const leftReview = review.filter((f) => !addressed.has(f.code));
  const leftAdvisory = advisory.filter((f) => !addressed.has(f.code));
  const projected = leftBlocking.length ? 'DENIED'
    : leftReview.length ? 'HOLD'
      : leftAdvisory.length ? 'CONDITIONAL'
        : 'CLEARED';

  return {
    moves,
    projection: {
      level: projected,
      source: verdict?.level ?? null,
      blockingLeft: leftBlocking.map((f) => f.code),
      reviewLeft: leftReview.map((f) => f.code),
      advisoryLeft: leftAdvisory.map((f) => f.code),
    },
    count: { moves: moves.length, filed: moves.filter((m) => m.action).length, waits: moves.filter((m) => m.needs === 'source').length },
    note: verdict?.level === projected
      ? 'No filed change moves this verdict; the moves below either wait on a source or change a record.'
      : `Projection only: ${moves.filter((m) => m.action).length} filed change(s) would move ${verdict?.level} → ${projected}. Press Run release to confirm — the projection is not a verdict.`,
  };
}

/** Small helper kept local so the planner does not import the whole domain geometry surface. */
function distanceApprox(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 3440.065;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
