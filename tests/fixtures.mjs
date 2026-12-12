/**
 * Fixtures for the node test suite: real NWS payload shapes (captured 2026-12-12) behind
 * a fake fetch, so the orchestrator can be exercised end-to-end without a network.
 */

export const OBS = {
  KBFI: {
    properties: {
      timestamp: '2026-12-12T05:15:00+00:00',
      textDescription: 'Mostly Cloudy',
      windDirection: { value: 150, unitCode: 'wmoUnit:degree_(angle)', qualityControl: 'V' },
      windSpeed: { value: 9.252, unitCode: 'wmoUnit:km_h-1', qualityControl: 'V' },
      windGust: { value: null, unitCode: 'wmoUnit:km_h-1', qualityControl: 'Z' },
      visibility: { value: 16093.44, unitCode: 'wmoUnit:m', qualityControl: 'C' },
      cloudLayers: [
        { amount: 'BKN', base: { value: 1341.12, unitCode: 'wmoUnit:m' } },
        { amount: 'BKN', base: { value: 1676.4, unitCode: 'wmoUnit:m' } },
      ],
      temperature: { value: 3, unitCode: 'wmoUnit:degC', qualityControl: 'V' },
      dewpoint: { value: -1, unitCode: 'wmoUnit:degC', qualityControl: 'V' },
      barometricPressure: { value: 102404.39, unitCode: 'wmoUnit:Pa', qualityControl: 'V' },
    },
  },
  KPDX: {
    properties: {
      timestamp: '2026-12-12T05:30:00+00:00',
      textDescription: 'Overcast',
      windDirection: { value: 210, unitCode: 'wmoUnit:degree_(angle)', qualityControl: 'V' },
      windSpeed: { value: 7.416, unitCode: 'wmoUnit:km_h-1', qualityControl: 'V' },
      windGust: { value: null, unitCode: 'wmoUnit:km_h-1', qualityControl: 'Z' },
      // Deliberately missing, as NWS reported it: quality flag Z means "no value".
      visibility: { value: null, unitCode: 'wmoUnit:m', qualityControl: 'Z' },
      cloudLayers: [{ amount: 'OVC', base: { value: 1310.64, unitCode: 'wmoUnit:m' } }],
      temperature: { value: 5, unitCode: 'wmoUnit:degC', qualityControl: 'V' },
      dewpoint: { value: 2, unitCode: 'wmoUnit:degC', qualityControl: 'V' },
      barometricPressure: { value: 102539.85, unitCode: 'wmoUnit:Pa', qualityControl: 'V' },
    },
  },
  KSLE: {
    properties: {
      timestamp: '2026-12-12T05:30:00+00:00',
      textDescription: 'Partly Cloudy',
      windDirection: { value: 170, unitCode: 'wmoUnit:degree_(angle)', qualityControl: 'V' },
      windSpeed: { value: 9.252, unitCode: 'wmoUnit:km_h-1', qualityControl: 'V' },
      windGust: { value: null, unitCode: 'wmoUnit:km_h-1', qualityControl: 'Z' },
      visibility: { value: 16093.44, unitCode: 'wmoUnit:m', qualityControl: 'C' },
      cloudLayers: [{ amount: 'BKN', base: { value: 1828.8, unitCode: 'wmoUnit:m' } }],
      temperature: { value: 4, unitCode: 'wmoUnit:degC', qualityControl: 'V' },
      dewpoint: { value: 1, unitCode: 'wmoUnit:degC', qualityControl: 'V' },
      barometricPressure: { value: 102539.85, unitCode: 'wmoUnit:Pa', qualityControl: 'V' },
    },
  },
};

export const TAF_TEXT = `
000
FTUS46 KSEW 120520
TAFBFI
TAF
KBFI 120520Z 1206/1306 13003KT P6SM BKN040
     FM121000 14003KT P6SM BKN025
     FM121500 15004KT P6SM BKN015 OVC020
     FM121800 14004KT P6SM OVC040
     FM122300 18005KT P6SM OVC045
     FM130500 19006KT -RA OVC022=
`;

export const TAF_LOW = `
FTUS46 KSEW 120520
TAFPDX
TAF
KPDX 120520Z 1206/1306 21004KT 1/2SM FG OVC002
     FM121200 22006KT 2SM BR OVC008
     FM121800 24008KT P6SM BKN030=
`;

export const ALERTS = { type: 'FeatureCollection', features: [] };

/**
 * Fake fetch with per-URL failure injection.
 * @param {object} opts
 * @param {string[]} [opts.fail] substrings of URLs that should answer 503
 * @param {object} [opts.obs] override observations by station
 */
export function makeFetch({ fail = [], obs = OBS, taf = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (fail.some((f) => url.includes(f))) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    const station = url.match(/stations\/(K[A-Z]{3})\/observations/);
    if (station) return json(obs[station[1]] || OBS.KBFI);
    const tafMatch = url.match(/TAF\/locations\/([A-Z]{3})/);
    if (tafMatch) {
      const local = taf[tafMatch[1]] ?? (tafMatch[1] === 'PDX' ? TAF_LOW : TAF_TEXT);
      return json({ productText: local, issuanceTime: '2026-12-12T05:20:00+00:00', productName: 'Terminal Aerodrome Forecast' });
    }
    if (url.includes('/alerts/active')) return json(ALERTS);
    if (url.includes('airports.json')) throw new Error('airports.json is loaded by the page, not by a run');
    return { ok: false, status: 404, json: async () => ({}) };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function json(payload) {
  return { ok: true, status: 200, json: async () => payload };
}
