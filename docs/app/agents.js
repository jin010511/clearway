/**
 * Clearway — agents.
 *
 * Each agent owns exactly one source of truth and returns typed findings:
 *
 *   { code, severity, agent, subject, message, evidence[], limit? }
 *
 * Rules an agent lives by:
 *   - a value it could not read travels as null and produces a REVIEW finding,
 *     never a silent pass;
 *   - every finding carries the raw evidence and the policy limit that produced it;
 *   - an agent never decides the verdict. The orchestrator joins the findings.
 */

import {
  SEVERITY, greatCircleNm, initialBearingDeg, windComponents, densityAltitudeFt,
  takeoffDistanceFt, landingDistanceFt, fuelPlan, solarEvents, isNight, minutesBetween,
  flightCategory, round, normaliseObservation, parseTaf, forecastAt,
} from './domain.js';
import { SOURCES, ToolError } from './data-sources.js';

const AGENT_LABEL = {
  weatherObs: 'Weather watch',
  route: 'Route & timing',
  forecast: 'Forecast check',
  runway: 'Runway & wind',
  performance: 'Performance',
  fuel: 'Fuel & endurance',
  crew: 'Crew duty',
  aircraft: 'Airworthiness',
  hazard: 'Hazards',
  precedent: 'Precedent model',
};

export function agentLabel(id) {
  return AGENT_LABEL[id] || id;
}

function finding({ code, severity, agent, subject = null, message, evidence = [], limit = null }) {
  return { code, severity, agent, subject, message, evidence, limit };
}

function ev(source, field, value, extra = {}) {
  return { source, field, value, ...extra };
}

const sm = (v) => (v === null || v === undefined ? 'unavailable' : `${round(v, 2)} SM`);
const ft = (v) => (v === null || v === undefined ? 'unavailable' : `${Math.round(v).toLocaleString('en-US')} ft`);

// ------------------------------------------------------------------ weather obs

export async function weatherObsAgent(ctx) {
  const { mission, airports, policy, tools } = ctx;
  const limits = policy.limits;
  const roles = [
    ['origin', mission.origin],
    ['destination', mission.destination],
    ['alternate', mission.alternate],
  ].filter(([, ident]) => ident);

  const observations = {};
  const findings = [];
  const evidence = [];

  await Promise.all(roles.map(async ([role, ident]) => {
    const airport = airports[ident];
    const url = SOURCES.observations(ident);
    try {
      const { data, meta } = await tools.getJson(url, { label: `${role} observation ${ident}` });
      const obs = normaliseObservation(data, ident);
      observations[role] = obs;
      evidence.push(ev(`NWS observation ${ident}`, 'observation', {
        observedAt: obs.observedAt?.toISOString() ?? null,
        wind: obs.windDirectionDeg === null ? `${round(obs.windSpeedKt, 0)} kt variable` : `${String(obs.windDirectionDeg).padStart(3, '0')}° at ${round(obs.windSpeedKt, 0)} kt${obs.gustKt ? ` gust ${round(obs.gustKt, 0)}` : ''}`,
        visibility: sm(obs.visibilitySm),
        ceiling: ft(obs.ceilingFt),
        temperature: obs.tempC === null ? 'unavailable' : `${round(obs.tempC, 0)} °C`,
        altimeter: obs.altimeterInHg === null ? 'unavailable' : `${round(obs.altimeterInHg, 2)} inHg`,
        flightCategory: obs.flightCategory,
        text: obs.textDescription,
      }, { url: meta.url, fetchedAt: meta.fetchedAt, cached: meta.cached, attempts: meta.attempts, ms: meta.ms }));

      const ageMin = obs.observedAt ? minutesBetween(obs.observedAt, ctx.now) : null;
      if (ageMin === null) {
        findings.push(finding({ code: 'WX_OBS_UNDATED', severity: 'REVIEW', agent: 'weatherObs', subject: ident, message: `${ident} observation carries no timestamp, so its age cannot be proven.` }));
      } else if (ageMin > limits.observationMaxAgeMin) {
        findings.push(finding({
          code: 'WX_OBS_STALE', severity: 'REVIEW', agent: 'weatherObs', subject: ident,
          message: `${ident} observation is ${Math.round(ageMin)} min old; the pack allows ${limits.observationMaxAgeMin} min.`,
          evidence: [ev(`NWS observation ${ident}`, 'observedAt', obs.observedAt.toISOString())],
          limit: { name: 'observationMaxAgeMin', value: limits.observationMaxAgeMin },
        }));
      }

      for (const [field, code, label, consequence] of [
        ['visibilitySm', 'WX_VIS_UNKNOWN', 'visibility', 'the minima cannot be checked'],
        ['windSpeedKt', 'WX_WIND_UNKNOWN', 'wind', 'the runway wind components and the fuel plan cannot be computed'],
        ['tempC', 'WX_TEMP_UNKNOWN', 'temperature', 'density altitude and the performance numbers cannot be computed'],
        ['altimeterInHg', 'WX_ALTIMETER_UNKNOWN', 'altimeter', 'pressure altitude and the performance numbers cannot be computed'],
      ]) {
        if (obs[field] === null) {
          const qcFlag = { visibilitySm: 'visibility', windSpeedKt: 'wind', tempC: 'temperature', altimeterInHg: 'pressure' }[field];
          findings.push(finding({
            code, severity: 'REVIEW', agent: 'weatherObs', subject: ident,
            message: `${ident} reports no ${label} (quality flag ${obs.qc?.[qcFlag] ?? 'missing'}), so ${consequence}.`,
            evidence: [ev(`NWS observation ${ident}`, field, null, { url: meta.url })],
          }));
        }
      }

      // Current conditions against the minima, for every airport on the release.
      const minVis = limits.minVisibilitySm[mission.operation] ?? 1;
      const minCig = limits.minCeilingFt[mission.operation] ?? 500;
      if (obs.visibilitySm !== null && obs.visibilitySm < minVis) {
        findings.push(finding({
          code: 'WX_VIS_BELOW', severity: 'DENY', agent: 'weatherObs', subject: ident,
          message: `${ident} visibility ${sm(obs.visibilitySm)} is below the ${minVis} SM ${mission.operation.toUpperCase()} minimum.`,
          evidence: [ev(`NWS observation ${ident}`, 'visibilitySm', round(obs.visibilitySm, 2), { url: meta.url })],
          limit: { name: `minVisibilitySm.${mission.operation}`, value: minVis },
        }));
      }
      if (obs.ceilingFt !== null && obs.ceilingFt < minCig) {
        findings.push(finding({
          code: 'WX_CEILING_BELOW', severity: 'DENY', agent: 'weatherObs', subject: ident,
          message: `${ident} ceiling ${ft(obs.ceilingFt)} is below the ${minCig} ft ${mission.operation.toUpperCase()} minimum.`,
          evidence: [ev(`NWS observation ${ident}`, 'ceilingFt', Math.round(obs.ceilingFt), { url: meta.url })],
          limit: { name: `minCeilingFt.${mission.operation}`, value: minCig },
        }));
      }
    } catch (err) {
      const reason = err instanceof ToolError ? `${err.kind}: ${err.message}` : String(err);
      findings.push(finding({
        code: 'WX_OBS_UNAVAILABLE', severity: 'REVIEW', agent: 'weatherObs', subject: ident,
        message: `No observation could be read for ${ident} (${reason}). Without it the minima cannot be checked.`,
        evidence: [ev(`NWS observation ${ident}`, 'request', reason, { url })],
      }));
    }
  }));

  return {
    findings,
    evidence,
    data: { observations },
    summary: roles.map(([role, ident]) => {
      const o = observations[role];
      if (!o) return `${ident}: no data`;
      return `${ident}: ${o.flightCategory} ${o.visibilitySm === null ? 'vis ?' : sm(o.visibilitySm)} ${o.ceilingFt === null ? 'no ceiling' : ft(o.ceilingFt)}`;
    }).join(' · '),
  };
}

function normaliseInto(ctx, data, ident) {
  return normaliseObservation(data, ident);
}

// ------------------------------------------------------------------ route

export async function routeAgent(ctx) {
  const { mission, airports, policy } = ctx;
  const origin = airports[mission.origin];
  const destination = airports[mission.destination];
  const alternate = mission.alternate ? airports[mission.alternate] : null;
  const findings = [];
  const evidence = [];

  if (!origin || !destination) {
    return {
      findings: [finding({ code: 'ROUTE_FIELD_MISSING', severity: 'DENY', agent: 'route', message: 'Origin or destination is not in the airport dataset.' })],
      evidence: [],
      data: {},
      summary: 'route unavailable',
    };
  }

  if (ctx.etd.getTime() < ctx.now.getTime() - 5 * 60e3) {
    findings.push(finding({
      code: 'ETD_IN_PAST', severity: 'DENY', agent: 'route',
      message: `The filed departure ${ctx.formatLocal(ctx.etd)} is already behind the desk clock ${ctx.formatLocal(ctx.now)}; a release cannot be signed for a time that has passed.`,
      evidence: [ev('Mission', 'etd', ctx.etd.toISOString(), { note: `run at ${ctx.now.toISOString()}` })],
    }));
  }

  const distanceNm = greatCircleNm(origin, destination);
  const alternateNm = alternate ? greatCircleNm(destination, alternate) : 0;
  const courseDeg = initialBearingDeg(origin, destination);

  const aircraft = ctx.aircraft;
  const etd = ctx.etd;
  const obs = ctx.results.weatherObs?.data?.observations || {};

  // Along-track wind: resolve each reported wind against the route course.
  const winds = [obs.origin, obs.destination].filter((o) => o && o.windSpeedKt !== null && o.windDirectionDeg !== null);
  const headwindKts = winds.map((o) => windComponents(o.windDirectionDeg, o.windSpeedKt, courseDeg).headwindKt);
  const meanHeadwind = headwindKts.length ? headwindKts.reduce((a, b) => a + b, 0) / headwindKts.length : 0;
  const groundSpeedKt = Math.max(60, aircraft.cruiseTasKt + meanHeadwind);
  const eteMin = (distanceNm / groundSpeedKt) * 60;
  const eta = new Date(etd.getTime() + eteMin * 60e3);
  const alternateEta = new Date(eta.getTime() + (alternateNm / Math.max(60, aircraft.cruiseTasKt)) * 60e3);

  if (!winds.length) {
    findings.push(finding({
      code: 'WIND_ESTIMATE_UNAVAILABLE', severity: 'ADVISORY', agent: 'route',
      message: 'No usable wind at either end, so the climb/cruise groundspeed is the still-air figure. Timing is optimistic if there is a headwind.',
    }));
  }

  evidence.push(ev('OurAirports', 'distanceNm', round(distanceNm, 1), { note: `${origin.ident} → ${destination.ident}, great circle` }));
  evidence.push(ev('OurAirports', 'alternateDistanceNm', round(alternateNm, 1), { note: alternate ? `${destination.ident} → ${alternate.ident}` : 'no alternate filed' }));
  evidence.push(ev('Derived', 'groundSpeedKt', round(groundSpeedKt, 0), { note: `TAS ${aircraft.cruiseTasKt} kt ${meanHeadwind >= 0 ? '+' : '−'} ${Math.abs(round(meanHeadwind, 0))} kt along-track` }));

  return {
    findings,
    evidence,
    data: { distanceNm, alternateNm, courseDeg, groundSpeedKt, eteMin, eta, alternateEta, etd, meanHeadwind },
    summary: `${round(distanceNm, 0)} nm, ${round(eteMin, 0)} min, ETA ${ctx.formatLocal(eta)}`.replace(/\s+/g, ' '),
  };
}

// ------------------------------------------------------------------ forecast

export async function forecastAgent(ctx) {
  const { mission, airports, policy, tools } = ctx;
  const route = ctx.results.route.data;
  const limits = policy.limits;
  const findings = [];
  const evidence = [];
  const tafs = {};

  const roles = [
    ['origin', mission.origin, route.etd],
    ['destination', mission.destination, route.eta],
    ['alternate', mission.alternate, route.alternateEta],
  ].filter(([, ident]) => ident);

  await Promise.all(roles.map(async ([role, ident, at]) => {
    const airport = airports[ident];
    const location = airport.taf_location;
    const url = SOURCES.taf(location);
    try {
      const { data, meta } = await tools.getJson(url, { label: `${role} TAF ${location}`, ttlMs: 600000 });
      const text = data.productText || '';
      const taf = parseTaf(text, { reference: data.issuanceTime ? new Date(data.issuanceTime) : ctx.now });
      tafs[role] = { ...taf, text, issuanceTime: data.issuanceTime, productName: data.productName };
      const ageMin = data.issuanceTime ? minutesBetween(new Date(data.issuanceTime), ctx.now) : null;
      evidence.push(ev(`NWS TAF ${location}`, 'forecast', {
        issuedAt: data.issuanceTime ?? null,
        validity: taf.validity ? `${taf.validity.from?.toISOString() ?? '?'} → ${taf.validity.to?.toISOString() ?? '?'}` : 'unparsed',
        periods: taf.periods.length,
        unparsedTokens: taf.unparsed,
      }, { url: meta.url, cached: meta.cached, note: text.trim().slice(0, 400) }));

      if (ageMin !== null && ageMin > limits.tafMaxAgeMin) {
        findings.push(finding({
          code: 'TAF_STALE', severity: 'REVIEW', agent: 'forecast', subject: ident,
          message: `${ident} TAF was issued ${Math.round(ageMin / 60)} h ago; the pack allows ${Math.round(limits.tafMaxAgeMin / 60)} h.`,
          limit: { name: 'tafMaxAgeMin', value: limits.tafMaxAgeMin },
        }));
      }
      const fcst = forecastAt(taf, at);
      if (!fcst) {
        findings.push(finding({
          code: 'TAF_ETD_UNCOVERED', severity: 'REVIEW', agent: 'forecast', subject: ident,
          message: `${ident} TAF does not cover the ${role === 'origin' ? 'departure' : 'arrival'} time ${ctx.formatLocal(at)}.`,
          evidence: [ev(`NWS TAF ${location}`, 'validity', taf.validity ? `${taf.validity.from?.toISOString()} → ${taf.validity.to?.toISOString()}` : 'unparsed', { url: meta.url })],
        }));
        return;
      }
      tafs[role].selected = fcst;

      const minVis = limits.minVisibilitySm[mission.operation] ?? 1;
      const minCig = limits.minCeilingFt[mission.operation] ?? 500;
      const when = role === 'origin' ? 'departure' : role === 'destination' ? 'arrival' : 'alternate arrival';
      if (fcst.visibilitySm === null) {
        findings.push(finding({
          code: 'FCST_VIS_UNKNOWN', severity: 'REVIEW', agent: 'forecast', subject: ident,
          message: `${ident} TAF group in force at ${when} does not state visibility in a form this parser reads (${taf.unparsed.join(' ') || 'no visibility group'}).`,
          evidence: [ev(`NWS TAF ${location}`, 'visibility', null, { url: meta.url })],
        }));
      } else if (fcst.visibilitySm < minVis) {
        findings.push(finding({
          code: 'FCST_VIS_BELOW', severity: 'DENY', agent: 'forecast', subject: ident,
          message: `${ident} forecast visibility ${sm(fcst.visibilitySm)} at ${when} is below the ${minVis} SM minimum.`,
          evidence: [ev(`NWS TAF ${location}`, 'forecastVisibilitySm', fcst.visibilitySm, { url: meta.url })],
          limit: { name: `minVisibilitySm.${mission.operation}`, value: minVis },
        }));
      }
      if (fcst.ceilingFt !== null && fcst.ceilingFt < minCig) {
        findings.push(finding({
          code: 'FCST_CEILING_BELOW', severity: 'DENY', agent: 'forecast', subject: ident,
          message: `${ident} forecast ceiling ${ft(fcst.ceilingFt)} at ${when} is below the ${minCig} ft minimum.`,
          evidence: [ev(`NWS TAF ${location}`, 'forecastCeilingFt', Math.round(fcst.ceilingFt), { url: meta.url })],
          limit: { name: `minCeilingFt.${mission.operation}`, value: minCig },
        }));
      }
      const convective = [...(fcst.weather || []), ...(fcst.tempo || []).flatMap((t) => t.weather || [])].filter((w) => /TS|GR|FZRA|SQ/.test(w));
      if (convective.length) {
        findings.push(finding({
          code: 'FCST_CONVECTIVE', severity: 'DENY', agent: 'forecast', subject: ident,
          message: `${ident} forecast carries ${[...new Set(convective)].join(', ')} at ${when}; the pack does not release into forecast thunderstorms, hail or freezing rain.`,
          evidence: [ev(`NWS TAF ${location}`, 'weather', [...new Set(convective)].join(' '), { url: meta.url })],
        }));
      }
    } catch (err) {
      const reason = err instanceof ToolError ? `${err.kind}: ${err.message}` : String(err);
      findings.push(finding({
        code: 'TAF_UNAVAILABLE', severity: 'REVIEW', agent: 'forecast', subject: ident,
        message: `No TAF could be read for ${ident} (${reason}). The release needs a forecast before it can be signed.`,
        evidence: [ev(`NWS TAF ${location}`, 'request', reason, { url })],
      }));
    }
  }));

  return {
    findings,
    evidence,
    data: { tafs },
    summary: roles.map(([role, ident, at]) => {
      const t = tafs[role];
      if (!t) return `${ident}: no TAF`;
      const s = t.selected;
      return `${ident} @${ctx.formatLocal(at).slice(11)}: ${s ? `${s.visibilitySm === null ? 'vis ?' : sm(s.visibilitySm)} ${s.ceilingFt === null ? '' : ft(s.ceilingFt)} ${s.weather.join(' ')}` : 'outside validity'}`.trim();
    }).join(' · '),
  };
}

// ------------------------------------------------------------------ runway

export async function runwayAgent(ctx) {
  const { mission, airports, policy } = ctx;
  const limits = policy.limits;
  const obs = ctx.results.weatherObs.data.observations;
  const findings = [];
  const evidence = [];

  const pick = (ident, role) => {
    const airport = airports[ident];
    const o = obs[role];
    if (!airport) {
      return { error: finding({ code: 'RWY_DATA_MISSING', severity: 'REVIEW', agent: 'runway', subject: ident, message: `${ident} is not in the airport dataset, so no runway can be checked.` }) };
    }
    const open = (airport.runways || []).filter((r) => !r.closed && r.length_ft && r.ends?.length);
    if (!open.length) {
      return { error: finding({ code: 'RWY_DATA_MISSING', severity: 'REVIEW', agent: 'runway', subject: ident, message: `${ident} has no open runway with usable data in the OurAirports extract.` }) };
    }
    if (!o || o.windSpeedKt === null || (o.windDirectionDeg === null && o.windSpeedKt > 3)) {
      const best = open[0];
      return {
        error: finding({ code: 'XWIND_UNKNOWN', severity: 'REVIEW', agent: 'runway', subject: ident, message: `Wind at ${ident} is ${o ? 'missing' : 'unavailable'}, so crosswind and runway selection cannot be checked.`, evidence: [ev(`NWS observation ${ident}`, 'wind', o ? null : 'no observation')] }),
        airport, runway: best,
      };
    }
    const ranked = [];
    for (const rwy of open) {
      for (const end of rwy.ends) {
        if (end.heading_true === null || end.heading_true === undefined) continue;
        const usableFt = (rwy.length_ft - (end.displaced_threshold_ft || 0)) * limits.runwayUsableFraction;
        const w = windComponents(o.windDirectionDeg ?? 0, o.windSpeedKt, end.heading_true);
        ranked.push({ rwy, end, ...w, usableFt, gustCross: o.gustKt ? windComponents(o.windDirectionDeg ?? 0, o.gustKt, end.heading_true).crosswindKt : w.crosswindKt });
      }
    }
    if (!ranked.length) {
      return { error: finding({ code: 'RWY_HEADING_UNKNOWN', severity: 'REVIEW', agent: 'runway', subject: ident, message: `${ident} runway ends carry no true heading in the dataset.` }) };
    }
    ranked.sort((a, b) => (b.headwindKt - a.headwindKt) || (a.crosswindKt - b.crosswindKt));
    const best = ranked[0];
    const advisories = [];
    const maxCross = Math.max(best.crosswindKt, best.gustCross);
    if (maxCross > limits.crosswindKt) {
      advisories.push(finding({
        code: 'XWIND_EXCEED', severity: 'DENY', agent: 'runway', subject: ident,
        message: `Best ${ident} runway ${best.end.ident} gives a ${round(maxCross, 0)} kt crosswind, over the ${limits.crosswindKt} kt limit.`,
        evidence: [ev(`NWS observation ${ident}`, 'wind', `${String(o.windDirectionDeg).padStart(3, '0')}° ${round(o.windSpeedKt, 0)}${o.gustKt ? `G${round(o.gustKt, 0)}` : ''} kt`, { note: `runway ${best.end.ident} heading ${best.end.heading_true}°T` })],
        limit: { name: 'crosswindKt', value: limits.crosswindKt },
      }));
    } else if (maxCross > limits.crosswindAdvisoryKt) {
      advisories.push(finding({
        code: 'XWIND_HIGH', severity: 'ADVISORY', agent: 'runway', subject: ident,
        message: `${ident} runway ${best.end.ident} crosswind ${round(maxCross, 0)} kt is high but inside the ${limits.crosswindKt} kt limit.`,
        limit: { name: 'crosswindAdvisoryKt', value: limits.crosswindAdvisoryKt },
      }));
    }
    if (best.headwindKt < -limits.tailwindKt) {
      advisories.push(finding({
        code: 'TAILWIND_EXCEED', severity: 'DENY', agent: 'runway', subject: ident,
        message: `Every open runway at ${ident} gives a ${round(-best.headwindKt, 0)} kt tailwind, over the ${limits.tailwindKt} kt limit.`,
        limit: { name: 'tailwindKt', value: limits.tailwindKt },
      }));
    }
    return { airport, runway: best.rwy, end: best.end, ...best, findings: advisories, ranked: ranked.slice(0, 4) };
  };

  const origin = pick(mission.origin, 'origin');
  const destination = pick(mission.destination, 'destination');
  for (const r of [origin, destination]) {
    if (r.error) findings.push(r.error);
    if (r.findings) findings.push(...r.findings);
  }
  if (origin.end) {
    evidence.push(ev('OurAirports runways', 'takeoffRunway', {
      runway: origin.end.ident, heading: origin.end.heading_true, lengthFt: origin.runway.length_ft,
      usedFt: Math.round(origin.usableFt), headwindKt: round(origin.headwindKt, 0), crosswindKt: round(origin.crosswindKt, 0), surface: origin.runway.surface,
    }, { note: `${origin.airport.ident} ${origin.runway.ident}` }));
  }
  if (destination.end) {
    evidence.push(ev('OurAirports runways', 'landingRunway', {
      runway: destination.end.ident, heading: destination.end.heading_true, lengthFt: destination.runway.length_ft,
      usedFt: Math.round(destination.usableFt), headwindKt: round(destination.headwindKt, 0), crosswindKt: round(destination.crosswindKt, 0), surface: destination.runway.surface,
    }, { note: `${destination.airport.ident} ${destination.runway.ident}` }));
  }

  return {
    findings,
    evidence,
    data: { origin, destination },
    summary: [origin.end ? `${mission.origin} ${origin.end.ident} ${round(origin.headwindKt, 0)}kt head / ${round(origin.crosswindKt, 0)}kt cross` : `${mission.origin} no runway`,
      destination.end ? `${mission.destination} ${destination.end.ident} ${round(destination.headwindKt, 0)}kt head / ${round(destination.crosswindKt, 0)}kt cross` : `${mission.destination} no runway`].join(' · '),
  };
}

// ------------------------------------------------------------------ performance

export async function performanceAgent(ctx) {
  const { mission, airports, policy } = ctx;
  const limits = policy.limits;
  const obs = ctx.results.weatherObs.data.observations;
  const rwy = ctx.results.runway.data;
  const aircraft = ctx.aircraft;
  const findings = [];
  const evidence = [];

  const fuelWeightLb = mission.fuelOnBoardGal * 6.7;
  const weightLb = aircraft.emptyLb + 200 + mission.cargoLb + fuelWeightLb;
  const weightRatio = weightLb / aircraft.maxTakeoffLb;
  evidence.push(ev('Operator records', 'takeoffWeightLb', Math.round(weightLb), { note: `empty ${aircraft.emptyLb} + crew 200 + cargo ${mission.cargoLb} + fuel ${Math.round(fuelWeightLb)}` }));

  if (weightLb > aircraft.maxTakeoffLb - limits.weightBufferLb) {
    findings.push(finding({
      code: 'OVERWEIGHT', severity: 'DENY', agent: 'performance',
      message: `Takeoff weight ${Math.round(weightLb).toLocaleString('en-US')} lb is at or over the ${aircraft.maxTakeoffLb.toLocaleString('en-US')} lb limit (policy buffer ${limits.weightBufferLb} lb).`,
      evidence: [ev('Operator records', 'weightLb', Math.round(weightLb))],
      limit: { name: 'maxTakeoffLb', value: aircraft.maxTakeoffLb },
    }));
  }

  const da = (role, ident) => {
    const o = obs[role];
    const airport = airports[ident];
    if (!o || o.tempC === null || o.altimeterInHg === null || !airport) return null;
    return { da: densityAltitudeFt({ elevationFt: airport.elevation_ft, altimeterInHg: o.altimeterInHg, tempC: o.tempC }), airport, obs: o };
  };

  const perf = { weightLb, weightRatio };

  const o = da('origin', mission.origin);
  if (!o) {
    findings.push(finding({
      code: 'PERF_UNVERIFIED', severity: 'REVIEW', agent: 'performance', subject: mission.origin,
      message: `Density altitude at ${mission.origin} cannot be computed (temperature or altimeter missing), so the takeoff distance is unverified.`,
    }));
  } else if (rwy.origin?.end) {
    const t = takeoffDistanceFt({
      baseRollFt: aircraft.takeoffReferenceRollFt,
      densityAltitudeFt: o.da,
      weightRatio,
      headwindKt: rwy.origin.headwindKt,
      surface: rwy.origin.runway.surface,
      policy: limits,
    });
    perf.takeoff = { ...t, densityAltitudeFt: o.da, usableFt: rwy.origin.usableFt, runway: rwy.origin.end.ident };
    evidence.push(ev('Derived', 'takeoff', {
      densityAltitudeFt: Math.round(o.da), requiredFt: Math.round(t.requiredFt), usableFt: Math.round(rwy.origin.usableFt),
    }, { note: `base ${aircraft.takeoffReferenceRollFt} ft × ${Object.entries(t.factors).map(([k, v]) => `${k} ${round(v, 2)}`).join(', ')}` }));
    const ratio = t.requiredFt / rwy.origin.usableFt;
    if (ratio > 1) {
      findings.push(finding({
        code: 'RWY_TOO_SHORT_TAKEOFF', severity: 'DENY', agent: 'performance', subject: mission.origin,
        message: `${mission.origin} runway ${rwy.origin.end.ident} needs ${Math.round(t.requiredFt).toLocaleString('en-US')} ft to ${Math.round(rwy.origin.usableFt).toLocaleString('en-US')} ft usable at ${Math.round(o.da).toLocaleString('en-US')} ft density altitude.`,
        evidence: [ev('Derived', 'takeoffRequiredFt', Math.round(t.requiredFt))],
        limit: { name: 'runwayUsableFraction', value: limits.runwayUsableFraction },
      }));
    } else if (ratio > 0.8) {
      findings.push(finding({
        code: 'RWY_MARGIN_LOW_TAKEOFF', severity: 'ADVISORY', agent: 'performance', subject: mission.origin,
        message: `Takeoff uses ${Math.round(ratio * 100)} % of the usable ${mission.origin} runway; the pack warns above 80 %.`,
      }));
    }
  }

  const d = da('destination', mission.destination);
  if (!d) {
    findings.push(finding({
      code: 'PERF_UNVERIFIED', severity: 'REVIEW', agent: 'performance', subject: mission.destination,
      message: `Density altitude at ${mission.destination} cannot be computed, so the landing distance is unverified.`,
    }));
  } else if (rwy.destination?.end) {
    const l = landingDistanceFt({
      baseRollFt: aircraft.landingReferenceRollFt,
      densityAltitudeFt: d.da,
      weightRatio: Math.min(1.2, weightLb / aircraft.maxLandingLb),
      headwindKt: rwy.destination.headwindKt,
      surface: rwy.destination.runway.surface,
      policy: limits,
    });
    perf.landing = { ...l, densityAltitudeFt: d.da, usableFt: rwy.destination.usableFt, runway: rwy.destination.end.ident };
    evidence.push(ev('Derived', 'landing', {
      densityAltitudeFt: Math.round(d.da), requiredFt: Math.round(l.requiredFt), usableFt: Math.round(rwy.destination.usableFt),
    }));
    const ratio = l.requiredFt / rwy.destination.usableFt;
    if (ratio > 1) {
      findings.push(finding({
        code: 'RWY_TOO_SHORT_LANDING', severity: 'DENY', agent: 'performance', subject: mission.destination,
        message: `${mission.destination} runway ${rwy.destination.end.ident} needs ${Math.round(l.requiredFt).toLocaleString('en-US')} ft to land, ${Math.round(rwy.destination.usableFt).toLocaleString('en-US')} ft usable.`,
      }));
    } else if (ratio > 0.8) {
      findings.push(finding({
        code: 'RWY_MARGIN_LOW_LANDING', severity: 'ADVISORY', agent: 'performance', subject: mission.destination,
        message: `Landing uses ${Math.round(ratio * 100)} % of the usable ${mission.destination} runway.`,
      }));
    }
  }

  return {
    findings,
    evidence,
    data: perf,
    summary: `${Math.round(weightLb).toLocaleString('en-US')} lb, DA ${perf.takeoff ? Math.round(perf.takeoff.densityAltitudeFt).toLocaleString('en-US') : '?'} ft, t/o ${perf.takeoff ? Math.round(perf.takeoff.requiredFt).toLocaleString('en-US') : '?'} ft`,
  };
}

// ------------------------------------------------------------------ fuel

export async function fuelAgent(ctx) {
  const { mission, airports, policy } = ctx;
  const limits = policy.limits;
  const route = ctx.results.route.data;
  const obs = ctx.results.weatherObs.data.observations;
  const aircraft = ctx.aircraft;
  const findings = [];

  const plan = fuelPlan({
    distanceNm: route.distanceNm,
    cruiseTasKt: aircraft.cruiseTasKt,
    headwindKt: route.meanHeadwind,
    burnGph: aircraft.burnGph,
    alternateDistanceNm: route.alternateNm,
    reserveMin: limits.fuelReserveMin,
    taxiMin: limits.taxiMin,
    usableGal: mission.fuelOnBoardGal,
  });

  const evidence = [ev('Derived', 'fuel', {
    requiredGal: round(plan.requiredGal, 1),
    onBoardGal: round(mission.fuelOnBoardGal, 1),
    marginGal: round(plan.marginGal, 1),
    groundSpeedKt: round(plan.groundSpeedKt, 0),
  }, { note: `trip ${round(plan.tripGal, 1)} + alternate ${round(plan.alternateGal, 1)} + reserve ${round(plan.reserveGal, 1)} + taxi ${round(plan.taxiGal, 1)}` })];

  if (plan.marginGal < 0) {
    findings.push(finding({
      code: 'FUEL_INSUFFICIENT', severity: 'DENY', agent: 'fuel',
      message: `Fuel on board ${round(mission.fuelOnBoardGal, 0)} gal is ${round(-plan.marginGal, 1)} gal short of the ${round(plan.requiredGal, 1)} gal the plan needs.`,
      limit: { name: 'fuelReserveMin', value: limits.fuelReserveMin },
    }));
  } else if (plan.marginFraction < limits.fuelMarginWarnFraction) {
    findings.push(finding({
      code: 'FUEL_MARGIN_LOW', severity: 'ADVISORY', agent: 'fuel',
      message: `Fuel margin is ${Math.round(plan.marginFraction * 100)} % over the plan; the pack warns under ${Math.round(limits.fuelMarginWarnFraction * 100)} %.`,
      limit: { name: 'fuelMarginWarnFraction', value: limits.fuelMarginWarnFraction },
    }));
  }
  if (route.alternateNm > 60) {
    findings.push(finding({
      code: 'ALTN_FAR', severity: 'ADVISORY', agent: 'fuel',
      message: `The alternate is ${round(route.alternateNm, 0)} nm from destination, beyond the 60 nm this pack plans fuel for.`,
    }));
  }
  if (!obs.origin || !obs.destination) {
    findings.push(finding({
      code: 'FUEL_WIND_UNVERIFIED', severity: 'ADVISORY', agent: 'fuel',
      message: 'Fuel was planned without a cross-checked wind at both ends, so the ground speed is an estimate.',
    }));
  }

  return { findings, evidence, data: plan, summary: `${round(plan.requiredGal, 0)} gal needed / ${round(mission.fuelOnBoardGal, 0)} on board (${round(plan.marginGal, 0)} gal margin)` };
}

// ------------------------------------------------------------------ crew

export async function crewAgent(ctx) {
  const { mission, airports, policy, operator } = ctx;
  const limits = policy.limits;
  const route = ctx.results.route.data;
  const crew = operator.crew.find((c) => c.id === mission.crewId) || operator.crew[0];
  const findings = [];

  const dutyStart = new Date(route.etd.getTime() - crew.reportMinBeforeEtd * 60e3);
  const dutyEnd = new Date(route.eta.getTime() + 30 * 60e3);
  const dutyHours = minutesBetween(dutyStart, dutyEnd) / 60;
  const lastRestEnd = new Date(route.etd.getTime() - crew.lastRestEndMinBeforeEtd * 60e3);
  const restHours = minutesBetween(lastRestEnd, dutyStart) / 60;
  const remainingHours = limits.maxDutyHours - dutyHours;

  const evidence = [ev('Operator records', 'duty', {
    dutyStart: dutyStart.toISOString(), dutyEnd: dutyEnd.toISOString(),
    dutyHours: round(dutyHours, 2), restHours: round(restHours, 1),
  }, { note: `report ${crew.reportMinBeforeEtd} min before ETD, 30 min after arrival; rest ends ${crew.lastRestEndMinBeforeEtd} min before ETD` })];

  if (dutyHours > limits.maxDutyHours) {
    findings.push(finding({
      code: 'DUTY_EXCEEDED', severity: 'DENY', agent: 'crew',
      message: `The duty day would run ${round(dutyHours, 1)} h against a ${limits.maxDutyHours} h limit.`,
      evidence: [ev('Operator records', 'dutyHours', round(dutyHours, 2))],
      limit: { name: 'maxDutyHours', value: limits.maxDutyHours },
    }));
  } else if (remainingHours < 1) {
    findings.push(finding({
      code: 'DUTY_NEAR_LIMIT', severity: 'ADVISORY', agent: 'crew',
      message: `Only ${round(remainingHours, 1)} h of duty remains after this leg.`,
    }));
  }
  if (restHours < limits.minRestHours) {
    findings.push(finding({
      code: 'REST_SHORT', severity: 'DENY', agent: 'crew',
      message: `Only ${round(restHours, 1)} h of rest before report against a ${limits.minRestHours} h minimum.`,
      limit: { name: 'minRestHours', value: limits.minRestHours },
    }));
  }
  if (crew.medicalDueDays !== undefined && crew.medicalDueDays <= 0) {
    findings.push(finding({ code: 'MEDICAL_EXPIRED', severity: 'DENY', agent: 'crew', message: 'The pilot medical certificate on file has expired.' }));
  } else if (crew.medicalDueDays !== undefined && crew.medicalDueDays < 30) {
    findings.push(finding({ code: 'MEDICAL_EXPIRING', severity: 'ADVISORY', agent: 'crew', message: `The pilot medical certificate expires in ${crew.medicalDueDays} days.` }));
  }

  const dest = airports[mission.destination];
  const solar = dest ? solarEvents(route.eta, dest.lat, dest.lon) : null;
  const nightLanding = dest ? isNight(route.eta, dest.lat, dest.lon, 15) : false;
  if (nightLanding) {
    if ((crew.nightLandings90d ?? 0) < limits.nightLandingsRequired) {
      findings.push(finding({
        code: 'NIGHT_CURRENCY', severity: 'DENY', agent: 'crew', subject: mission.destination,
        message: `The landing at ${mission.destination} falls after sunset (${ctx.formatLocal(route.eta).slice(11)} local, sunset ${solar?.sunset ? ctx.formatLocal(solar.sunset).slice(11) : '?'}) and the pilot has ${crew.nightLandings90d}/${limits.nightLandingsRequired} night landings in ${limits.nightCurrencyDays} days.`,
        evidence: [ev('Derived', 'solar', { sunset: solar?.sunset?.toISOString(), eta: route.eta.toISOString(), declinationDeg: solar ? round(solar.declinationDeg, 2) : null })],
        limit: { name: 'nightLandingsRequired', value: limits.nightLandingsRequired },
      }));
    } else {
      findings.push(finding({
        code: 'NIGHT_OP', severity: 'ADVISORY', agent: 'crew', subject: mission.destination,
        message: `The landing at ${mission.destination} is after sunset; night currency is current (${crew.nightLandings90d} landings).`,
      }));
    }
  }

  return {
    findings,
    evidence,
    data: { crew, dutyStart, dutyEnd, dutyHours, restHours, remainingHours, nightLanding, solar },
    summary: `duty ${round(dutyHours, 1)} h, rest ${round(restHours, 1)} h, ${nightLanding ? 'night landing' : 'daylight landing'}`,
  };
}

// ------------------------------------------------------------------ aircraft

export async function aircraftAgent(ctx) {
  const { mission, policy, operator } = ctx;
  const limits = policy.limits;
  const aircraft = ctx.aircraft;
  const defects = (operator.defects || []).filter((d) => d.tail === mission.tail);
  const findings = [];

  const evidence = [ev('Operator records', 'defects', defects.map((d) => ({ id: d.id, mel: d.mel, expiresInHours: d.deferralExpiresHours, system: d.system })))];

  for (const d of defects) {
    if (d.noGo) {
      findings.push(finding({
        code: 'DEFECT_NOGO', severity: 'DENY', agent: 'aircraft', subject: mission.tail,
        message: `${d.id} — ${d.description} — is a no-go item.`,
        evidence: [ev('Operator records', d.id, d.description)],
      }));
      continue;
    }
    if (d.deferralExpiresHours <= 0) {
      findings.push(finding({
        code: 'MEL_EXPIRED', severity: 'DENY', agent: 'aircraft', subject: mission.tail,
        message: `${d.id} (MEL ${d.mel}) — ${d.description} — is past its deferral.`,
      }));
    } else if (d.deferralExpiresHours < limits.melExpiryWarnHours) {
      findings.push(finding({
        code: 'MEL_EXPIRING', severity: 'ADVISORY', agent: 'aircraft', subject: mission.tail,
        message: `${d.id} (MEL ${d.mel}) expires in ${d.deferralExpiresHours} h — ${d.description}.`,
        limit: { name: 'melExpiryWarnHours', value: limits.melExpiryWarnHours },
      }));
    }
  }
  if (defects.length) {
    findings.push(finding({
      code: 'MEL_OPEN', severity: 'ADVISORY', agent: 'aircraft', subject: mission.tail,
      message: `${defects.length} open deferred item${defects.length > 1 ? 's' : ''} on ${mission.tail}; the release carries them.`,
      evidence: defects.map((d) => ev('Operator records', d.id, d.description)),
    }));
  }

  if (aircraft.airworthinessDueDays !== undefined && aircraft.airworthinessDueDays < 0) {
    findings.push(finding({ code: 'AIRWORTHINESS_EXPIRED', severity: 'DENY', agent: 'aircraft', subject: mission.tail, message: 'The airworthiness date on file has passed.' }));
  } else if (aircraft.airworthinessDueDays !== undefined && aircraft.airworthinessDueDays < 14) {
    findings.push(finding({ code: 'AIRWORTHINESS_DUE', severity: 'ADVISORY', agent: 'aircraft', subject: mission.tail, message: `Airworthiness due in ${aircraft.airworthinessDueDays} days.` }));
  }

  return { findings, evidence, data: { defects }, summary: `${defects.length} open defect(s), ${aircraft.type}` };
}

// ------------------------------------------------------------------ hazard

export async function hazardAgent(ctx) {
  const { mission, airports, policy, tools } = ctx;
  const limits = policy.limits;
  const findings = [];
  const evidence = [];
  const alerts = {};

  const points = [
    ['origin', mission.origin],
    ['destination', mission.destination],
  ].filter(([, ident]) => ident && airports[ident]);

  await Promise.all(points.map(async ([role, ident]) => {
    const a = airports[ident];
    const url = SOURCES.alerts(a.lat, a.lon);
    try {
      const { data, meta } = await tools.getJson(url, { label: `${role} alerts ${ident}`, ttlMs: 300000 });
      const feats = (data.features || []).map((f) => ({
        event: f.properties?.event, severity: f.properties?.severity, onset: f.properties?.onset, ends: f.properties?.ends,
        area: f.properties?.areaDesc,
      }));
      alerts[role] = feats;
      evidence.push(ev(`NWS alerts ${ident}`, 'active', feats, { url: meta.url }));
      for (const f of feats) {
        if ((limits.alertSeverityDeny || []).includes(f.severity)) {
          findings.push(finding({ code: 'HAZARD_ACTIVE', severity: 'DENY', agent: 'hazard', subject: ident, message: `${ident}: ${f.event} (${f.severity}) is in force.`, evidence: [ev(`NWS alerts ${ident}`, f.event, f.severity)] }));
        } else if ((limits.alertSeverityReview || []).includes(f.severity)) {
          findings.push(finding({ code: 'HAZARD_ADVISORY', severity: 'REVIEW', agent: 'hazard', subject: ident, message: `${ident}: ${f.event} (${f.severity}) is in force; the pack asks for a look.` }));
        }
      }
    } catch (err) {
      const reason = err instanceof ToolError ? `${err.kind}: ${err.message}` : String(err);
      findings.push(finding({
        code: 'HAZARD_UNAVAILABLE', severity: 'REVIEW', agent: 'hazard', subject: ident,
        message: `Active weather alerts for ${ident} could not be read (${reason}), so hazards are unverified.`,
        evidence: [ev(`NWS alerts ${ident}`, 'request', reason, { url })],
      }));
    }
  }));

  const total = Object.values(alerts).reduce((n, a) => n + a.length, 0);
  return { findings, evidence, data: { alerts }, summary: `${total} active alert(s)` };
}
