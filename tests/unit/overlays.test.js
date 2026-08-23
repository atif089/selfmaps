'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  HttpError,
  decodePolyline,
  normalizeColor,
  parseOverlays,
} = require('../../dist/overlays');

const LIMITS = { maxMarkers: 100, maxGeoJsonBytes: 256 * 1024, allowRemoteIcons: true };

test('decodePolyline decodes a known Google-encoded polyline', () => {
  const coords = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.equal(coords.length, 3);
  const [[lng0, lat0], [lng1, lat1], [lng2, lat2]] = coords;
  assert.ok(Math.abs(lat0 - 38.5) < 1e-3 && Math.abs(lng0 - -120.2) < 1e-3);
  assert.ok(Math.abs(lat1 - 40.7) < 1e-3 && Math.abs(lng1 - -120.95) < 1e-3);
  assert.ok(Math.abs(lat2 - 43.252) < 1e-3 && Math.abs(lng2 - -126.453) < 1e-3);
});

test('normalizeColor expands 3-digit hex and lowercases', () => {
  assert.equal(normalizeColor('f00', '#000'), '#ff0000');
});

test('normalizeColor passes through 6-digit hex', () => {
  assert.equal(normalizeColor('E74C3C', '#000'), '#e74c3c');
});

test('normalizeColor strips alpha from 8-digit hex', () => {
  assert.equal(normalizeColor('e74c3c80', '#000'), '#e74c3c');
});

test('normalizeColor falls back on invalid input', () => {
  assert.equal(normalizeColor('not-a-color', '#7e7e7e'), '#7e7e7e');
  assert.equal(normalizeColor(undefined, '#7e7e7e'), '#7e7e7e');
});

test('parseOverlays: pin with default color, no label', () => {
  const { markers } = parseOverlays('pin-s(-74,40.7)', LIMITS);
  assert.equal(markers.length, 1);
  assert.deepEqual(markers[0], {
    lon: -74, lat: 40.7, kind: 'pin', size: 's', label: undefined, color: '#7e7e7e',
  });
});

test('parseOverlays: pin with color and label, label uppercased and truncated', () => {
  const { markers } = parseOverlays('pin-l-abc+e74c3c(-74,40.7)', LIMITS);
  assert.equal(markers[0].size, 'l');
  assert.equal(markers[0].color, '#e74c3c');
  assert.equal(markers[0].label, 'AB');
});

test('parseOverlays: multiple pins, auto-fit friendly', () => {
  const { markers } = parseOverlays(
    'pin-l-A+e74c3c(-122.42,37.78),pin-s-B+2980b9(-122.40,37.76)',
    LIMITS
  );
  assert.equal(markers.length, 2);
  assert.equal(markers[1].label, 'B');
});

test('parseOverlays: url- marker becomes an icon marker', () => {
  const { markers } = parseOverlays('url-https%3A%2F%2Fexample.com%2Ficon.png(-74,40.7)', LIMITS);
  assert.equal(markers[0].kind, 'icon');
  assert.equal(markers[0].iconUrl, 'https://example.com/icon.png');
});

test('parseOverlays: url- marker rejected when remote icons disabled', () => {
  assert.throws(
    () => parseOverlays('url-https%3A%2F%2Fexample.com%2Ficon.png(-74,40.7)', { ...LIMITS, allowRemoteIcons: false }),
    (e) => e instanceof HttpError && e.status === 403
  );
});

test('parseOverlays: url- marker rejects non-http(s) scheme', () => {
  assert.throws(
    () => parseOverlays('url-ftp%3A%2F%2Fexample.com%2Ficon.png(-74,40.7)', LIMITS),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: path defaults', () => {
  const { paths } = parseOverlays('path(_p~iF~ps|U_ulLnnqC_mqNvxq%60@)', LIMITS);
  assert.equal(paths.length, 1);
  assert.equal(paths[0].strokeWidth, 5);
  assert.equal(paths[0].strokeColor, '#3887be');
  assert.equal(paths[0].strokeOpacity, 1);
  assert.equal(paths[0].fillColor, undefined);
  assert.equal(paths[0].coords.length, 3);
});

test('parseOverlays: path with explicit stroke and fill', () => {
  const { paths } = parseOverlays(
    'path-3+0a0-1+0a0-0.3(_p~iF~ps|U_ulLnnqC_mqNvxq%60@)',
    LIMITS
  );
  assert.equal(paths[0].strokeWidth, 3);
  assert.equal(paths[0].strokeColor, '#00aa00');
  assert.equal(paths[0].strokeOpacity, 1);
  assert.equal(paths[0].fillColor, '#00aa00');
  assert.equal(paths[0].fillOpacity, 0.3);
});

test('parseOverlays: path stroke width clamps to 50', () => {
  const { paths } = parseOverlays('path-999(_p~iF~ps|U_ulLnnqC_mqNvxq%60@)', LIMITS);
  assert.equal(paths[0].strokeWidth, 50);
});

test('parseOverlays: path with fewer than 2 points is rejected', () => {
  // A single-point polyline (one lat/lng pair only).
  assert.throws(
    () => parseOverlays('path(_p~iF~ps|U)', LIMITS),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: geojson Feature form', () => {
  const geojson = encodeURIComponent(JSON.stringify({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [-73.99, 40.73] },
    properties: { 'marker-color': '#e74c3c', 'marker-size': 'large', 'marker-symbol': 'B' },
  }));
  const { markers, geojson: gj } = parseOverlays(`geojson(${geojson})`, LIMITS);
  assert.equal(markers.length, 1);
  assert.equal(markers[0].size, 'l');
  assert.equal(markers[0].color, '#e74c3c');
  assert.equal(markers[0].label, 'B');
  // The point was extracted out of the geojson overlay, leaving no features.
  assert.equal(gj[0].data.features.length, 0);
});

test('parseOverlays: geojson bare-geometry form', () => {
  const geojson = encodeURIComponent(JSON.stringify({
    type: 'LineString',
    coordinates: [[-73.99, 40.73], [-73.98, 40.74]],
  }));
  const { geojson: gj } = parseOverlays(`geojson(${geojson})`, LIMITS);
  assert.equal(gj[0].data.type, 'FeatureCollection');
  assert.equal(gj[0].data.features[0].geometry.type, 'LineString');
});

test('parseOverlays: geojson FeatureCollection form, mixed Point + LineString', () => {
  const geojson = encodeURIComponent(JSON.stringify({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: {} },
      { type: 'Feature', geometry: { type: 'LineString', coordinates: [[1, 2], [3, 4]] }, properties: {} },
    ],
  }));
  const { markers, geojson: gj } = parseOverlays(`geojson(${geojson})`, LIMITS);
  assert.equal(markers.length, 1);
  assert.equal(gj[0].data.features.length, 1);
  assert.equal(gj[0].data.features[0].geometry.type, 'LineString');
});

test('parseOverlays: geojson exceeding maxGeoJsonBytes is rejected', () => {
  const geojson = encodeURIComponent(JSON.stringify({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [1, 2] },
    properties: { note: 'x'.repeat(1000) },
  }));
  assert.throws(
    () => parseOverlays(`geojson(${geojson})`, { ...LIMITS, maxGeoJsonBytes: 10 }),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: invalid geojson JSON is rejected', () => {
  assert.throws(
    () => parseOverlays(`geojson(${encodeURIComponent('{not json')})`, LIMITS),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: malformed overlay item (no parens) is rejected', () => {
  assert.throws(
    () => parseOverlays('pin-s-74,40.7', LIMITS),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: unknown overlay type is rejected', () => {
  assert.throws(
    () => parseOverlays('foo(1,2)', LIMITS),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: too many markers is rejected', () => {
  assert.throws(
    () => parseOverlays('pin-s(1,1),pin-s(2,2)', { ...LIMITS, maxMarkers: 1 }),
    (e) => e instanceof HttpError && e.status === 422
  );
});

test('parseOverlays: empty spec returns empty overlays', () => {
  const overlays = parseOverlays(undefined, LIMITS);
  assert.deepEqual(overlays, { markers: [], paths: [], geojson: [] });
});
