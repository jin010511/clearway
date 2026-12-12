import test from 'node:test';
import assert from 'node:assert/strict';
import {
  greatCircleNm, initialBearingDeg, windComponents, densityAltitudeFt, takeoffDistanceFt,
  fuelPlan, solarEvents, isNight, flightCategory, ceilingFromLayers, normaliseObservation,
  parseTaf, forecastAt, computeVerdict, canonicalJson, zonedToUtc, formatInZone, round, nextLocalMorning,
} from '../docs/app/domain.js';
import { OBS, TAF_TEXT } from './fixtures.mjs';

test('great-circle distance agrees with the published KBFI→KPDX run', () => {
  const bfi = { lat: 47.53, lon: -122.3 };
  const pdx = { lat: 45.589, lon: -122.596 };
  const d = greatCircleNm(bfi, pdx);
  assert.ok(d > 110 && d < 120, `expected ~115 nm, got ${d}`);
  const course = initialBearingDeg(bfi, pdx);
  assert.ok(course > 175 && course < 190, `expected a southerly course, got ${course}`);
});

test('wind resolves into head and cross components', () => {
  assert.equal(round(windComponents(90, 10, 90).headwindKt, 3), 10);
  assert.equal(round(windComponents(90, 10, 90).crosswindKt, 3), 0);
  assert.equal(round(windComponents(180, 10, 90).crosswindKt, 3), 10);
  assert.equal(round(windComponents(180, 10, 90).headwindKt, 3), 0);
  const tail = windComponents(270, 10, 90);
  assert.equal(round(tail.headwindKt, 3), -10);
  assert.equal(round(windComponents(135, 10, 90).crosswindKt, 2), 7.07);
});

test('density altitude follows the standard approximation', () => {
  const da = densityAltitudeFt({ elevationFt: 0, altimeterInHg: 29.92, tempC: 30 });
  assert.ok(Math.abs(da - 1800) < 60, `expected ~1800 ft, got ${da}`);
  const seaLevelIsa = densityAltitudeFt({ elevationFt: 0, altimeterInHg: 29.92, tempC: 15 });
  assert.ok(Math.abs(seaLevelIsa) < 1);
});

test('takeoff distance grows with density altitude, weight and runway surface', () => {
  const base = { baseRollFt: 2035, weightRatio: 1, headwindKt: 0, surface: 'ASP', policy: { takeoffMargin: 0.15 } };
  const low = takeoffDistanceFt({ ...base, densityAltitudeFt: 0 });
  const high = takeoffDistanceFt({ ...base, densityAltitudeFt: 4000 });
  assert.ok(high.requiredFt > low.requiredFt);
  const grass = takeoffDistanceFt({ ...base, densityAltitudeFt: 0, surface: 'TURF' });
  assert.ok(grass.requiredFt > low.requiredFt * 1.4);
  assert.equal(round(low.requiredFt / (2035 * 1.15), 2), 1);
});

test('fuel plan adds trip, alternate, reserve and taxi', () => {
  const plan = fuelPlan({ distanceNm: 115, cruiseTasKt: 160, headwindKt: -10, burnGph: 62, alternateDistanceNm: 45, reserveMin: 45, taxiMin: 10, usableGal: 245 });
  assert.ok(plan.groundSpeedKt === 150);
  const expected = (115 / 150) * 62 + (45 / 150) * 62 + (45 / 60) * 62 + (10 / 60) * 62;
  assert.ok(Math.abs(plan.requiredGal - expected) < 0.01);
  assert.ok(Math.abs(plan.marginGal - (245 - expected)) < 0.01);
});

test('sunrise and sunset for Seattle in December match published times', () => {
  const ev = solarEvents(new Date('2026-12-12T18:00:00Z'), 47.53, -122.3);
  const sunrise = ev.sunrise.toISOString();
  const sunset = ev.sunset.toISOString();
  // 2026-12-12 Seattle: sunrise 07:47 PST (15:47 UTC), sunset 16:19 PST (00:19 UTC next day).
  assert.ok(sunrise.startsWith('2026-12-12T15:4'), `sunrise ${sunrise}`);
  assert.ok(sunset.startsWith('2026-12-13T00:1') || sunset.startsWith('2026-12-13T00:2'), `sunset ${sunset}`);
});

test('night is detected around the sunset, with a buffer', () => {
  const afterSunset = new Date('2026-12-13T01:00:00Z');
  const midDay = new Date('2026-12-12T20:00:00Z');
  assert.equal(isNight(afterSunset, 47.53, -122.3), true);
  assert.equal(isNight(midDay, 47.53, -122.3), false);
});

test('flight category follows the FAA thresholds', () => {
  assert.equal(flightCategory(10, 5000), 'VFR');
  assert.equal(flightCategory(4, 5000), 'MVFR');
  assert.equal(flightCategory(2, 5000), 'IFR');
  assert.equal(flightCategory(0.5, 5000), 'LIFR');
  assert.equal(flightCategory(5, 800), 'IFR');
  assert.equal(flightCategory(null, 5000), 'UNKNOWN');
});

test('ceiling is the lowest broken or overcast layer in feet', () => {
  const layers = [
    { amount: 'FEW', base: { value: 300 } },
    { amount: 'BKN', base: { value: 900 } },
    { amount: 'OVC', base: { value: 1500 } },
  ];
  assert.ok(Math.abs(ceilingFromLayers(layers) - 2952.76) < 1);
  assert.equal(ceilingFromLayers([{ amount: 'SCT', base: { value: 300 } }]), null);
});

test('an observation with a Z quality flag keeps the field as null, never zero', () => {
  const obs = normaliseObservation(OBS.KPDX, 'KPDX');
  assert.equal(obs.visibilitySm, null);
  assert.equal(obs.qc.visibility, 'Z');
  assert.equal(obs.windSpeedKt !== null, true);
  const bfi = normaliseObservation(OBS.KBFI, 'KBFI');
  assert.ok(Math.abs(bfi.visibilitySm - 10) < 0.01);
  assert.ok(bfi.windSpeedKt > 4.9 && bfi.windSpeedKt < 5.1);
  assert.ok(Math.abs(bfi.altimeterInHg - 30.24) < 0.02);
});

test('a real TAF parses into forecast periods and answers for a time', () => {
  const taf = parseTaf(TAF_TEXT, { reference: new Date('2026-12-12T05:20:00Z') });
  assert.ok(taf.periods.length >= 5, `periods ${taf.periods.length}`);
  assert.ok(taf.validity.from.toISOString().startsWith('2026-12-12T06'));
  assert.ok(taf.validity.to.toISOString().startsWith('2026-12-13T06'));
  const at = new Date('2026-12-12T16:30:00Z');
  const fcst = forecastAt(taf, at);
  assert.ok(fcst, 'a forecast should cover 16:30Z');
  assert.equal(fcst.visibilitySm, 6);
  assert.ok(Math.abs(fcst.ceilingFt - 1500) < 1, `ceiling ${fcst.ceilingFt}`);
});

test('a forecast window that is not covered returns null instead of guessing', () => {
  const taf = parseTaf(TAF_TEXT, { reference: new Date('2026-12-12T05:20:00Z') });
  assert.equal(forecastAt(taf, new Date('2026-12-20T12:00:00Z')), null);
});

test('verdict is the worst severity present', () => {
  assert.equal(computeVerdict([]).level, 'CLEARED');
  assert.equal(computeVerdict([{ code: 'A', severity: 'ADVISORY' }]).level, 'CONDITIONAL');
  assert.equal(computeVerdict([{ code: 'A', severity: 'ADVISORY' }, { code: 'B', severity: 'REVIEW' }]).level, 'HOLD');
  const v = computeVerdict([{ code: 'B', severity: 'REVIEW' }, { code: 'C', severity: 'DENY' }]);
  assert.equal(v.level, 'DENIED');
  assert.deepEqual(v.blocking, ['C']);
});

test('the next morning departure never lands on the wrong day', () => {
  // 00:00 Pacific on 12 Dec -> the same day's 09:00, not the next day's.
  assert.equal(nextLocalMorning(new Date('2026-12-12T08:00:00Z'), 'America/Los_Angeles').toISOString(), '2026-12-12T17:00:00.000Z');
  // 12:00 Pacific on 12 Dec -> 09:00 on the 13th.
  assert.equal(nextLocalMorning(new Date('2026-12-12T20:00:00Z'), 'America/Los_Angeles').toISOString(), '2026-12-13T17:00:00.000Z');
  // 23:59 Pacific -> next day 09:00.
  assert.equal(nextLocalMorning(new Date('2026-12-13T07:59:00Z'), 'America/Los_Angeles').toISOString(), '2026-12-13T17:00:00.000Z');
});

test('canonical JSON is key-order independent, so trace hashes are stable', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), canonicalJson({ a: [2, { c: 3, d: 4 }], b: 1 }));
});

test('local wall clock converts to the right UTC instant in winter and summer', () => {
  assert.equal(zonedToUtc('2026-12-12T08:00', 'America/Los_Angeles').toISOString(), '2026-12-12T16:00:00.000Z');
  assert.equal(zonedToUtc('2026-07-12T08:00', 'America/Los_Angeles').toISOString(), '2026-07-12T15:00:00.000Z');
  assert.equal(formatInZone(new Date('2026-12-12T16:00:00Z'), 'America/Los_Angeles'), '2026-12-12 08:00');
});
