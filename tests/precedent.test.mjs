import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { trainLogistic, aucOf, featureVector, FEATURES } from '../docs/app/precedent.js';

const here = dirname(fileURLToPath(import.meta.url));
const precedents = JSON.parse(readFileSync(join(here, '../docs/app/data/precedents.json'), 'utf8'));

test('the shipped history trains a model that beats chance on the holdout', () => {
  const model = trainLogistic(precedents.rows);
  assert.equal(model.weights.length, FEATURES.length);
  assert.ok(model.metrics.holdoutAuc === null || model.metrics.holdoutAuc > 0.6, `holdout AUC ${model.metrics.holdoutAuc}`);
  assert.ok(model.metrics.trainAccuracy > 0.6, `train acc ${model.metrics.trainAccuracy}`);
  assert.ok(model.metrics.finalLoss < 0.69, `loss ${model.metrics.finalLoss}`);
});

test('training is deterministic: same rows, same weights', () => {
  const a = trainLogistic(precedents.rows);
  const b = trainLogistic(precedents.rows);
  assert.deepEqual(a.weights, b.weights);
  assert.equal(a.bias, b.bias);
});

test('a benign mission scores higher than a hostile one', () => {
  const model = trainLogistic(precedents.rows);
  const benign = featureVector({ crosswindKt: 5, visibilitySm: 10, ceilingKft: 6, densityAltitudeKft: 0.2, fuelMargin: 0.6, dutyRemainingH: 6, openMel: 0, night: 0 });
  const hostile = featureVector({ crosswindKt: 30, visibilitySm: 0.25, ceilingKft: 0.2, densityAltitudeKft: 3, fuelMargin: -0.2, dutyRemainingH: 0.3, openMel: 3, night: 1 });
  assert.ok(model.predict(benign) > model.predict(hostile));
});

test('distance to history grows for a mission unlike anything recorded', () => {
  const model = trainLogistic(precedents.rows);
  const typical = model.distance(featureVector({ crosswindKt: 12, visibilitySm: 6, ceilingKft: 3, densityAltitudeKft: 0.5, fuelMargin: 0.5, dutyRemainingH: 5, openMel: 1, night: 0 }));
  const extreme = model.distance(featureVector({ crosswindKt: 31, visibilitySm: 0.25, ceilingKft: 0.2, densityAltitudeKft: 3.2, fuelMargin: -0.25, dutyRemainingH: 0.2, openMel: 3, night: 1 }));
  assert.ok(extreme.maxZ > typical.maxZ);
  assert.ok(extreme.maxZ > 1.5);
});

test('AUC of a perfect ranking is 1', () => {
  assert.equal(aucOf([{ p: 0.9, y: 1 }, { p: 0.8, y: 1 }, { p: 0.2, y: 0 }, { p: 0.1, y: 0 }]), 1);
  assert.equal(aucOf([{ p: 0.1, y: 1 }, { p: 0.9, y: 0 }]), 0);
});
