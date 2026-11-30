'use strict';
// Mapbox Static Images API compatibility: style mapping, before_layer,
// CSS-style padding, Maki pin symbols and percent-encoded overlay delimiters.
process.env.STYLE_ALIASES = 'acme/brand=dark, night=dark, mapbox/streets-v12=basic, bad/one=nope';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { HttpError, parseOverlays, labelOrSymbol } = require('../../dist/overlays');
const { parsePadding, fitBounds } = require('../../dist/camera');
const { buildStyle, resolveStyleName, styleExists } = require('../../dist/style');
const { buildMarkerImages, parsePinStyle, PIN_DEFAULT_COLORS } = require('../../dist/markers');
const { makiPaths, hasMakiIcon } = require('../../dist/maki');

const LIMITS = { maxMarkers: 100, maxGeoJsonBytes: 256 * 1024, allowRemoteIcons: true };
const is422 = (e) => e instanceof HttpError && e.status === 422;

// --- style mapping ---------------------------------------------------------

test('styleExists: bundled styles exist, unsafe names never do', () => {
  assert.equal(styleExists('basic'), true);
  assert.equal(styleExists('dark'), true);
  assert.equal(styleExists('nope'), false);
  assert.equal(styleExists('../package'), false);
});

test('resolveStyleName: a local style file named like the style id wins', () => {
  assert.equal(resolveStyleName('anyone', 'dark'), 'dark');
  assert.equal(resolveStyleName('anyone', 'alt'), 'alt');
});

test('resolveStyleName: Mapbox core styles map to the nearest local style, any version', () => {
  assert.equal(resolveStyleName('mapbox', 'dark-v11'), 'dark');
  assert.equal(resolveStyleName('mapbox', 'navigation-night-v1'), 'dark');
  assert.equal(resolveStyleName('mapbox', 'light-v10'), 'basic');
  assert.equal(resolveStyleName('mapbox', 'outdoors-v12'), 'alt');
  assert.equal(resolveStyleName('mapbox', 'streets-v11'), 'alt');
});

test('resolveStyleName: STYLE_ALIASES overrides built-ins, by user/id or bare id', () => {
  assert.equal(resolveStyleName('mapbox', 'streets-v12'), 'basic');
  assert.equal(resolveStyleName('Acme', 'Brand'), 'dark');
  assert.equal(resolveStyleName('whoever', 'night'), 'dark');
});

test('resolveStyleName: unknown ids and aliases to missing styles fall back to the default', () => {
  assert.equal(resolveStyleName('mapbox', 'satellite-v9'), 'basic');
  assert.equal(resolveStyleName('someone', 'cjxyz123'), 'basic');
  assert.equal(resolveStyleName('bad', 'one'), 'basic');
  assert.equal(resolveStyleName('x', '..%2Fpackage'), 'basic');
});

test('buildStyle: styleName selects a different base style', () => {
  const src = { type: 'vector', url: 'x' };
  const none = { markers: [], paths: [], geojson: [] };
  const basic = buildStyle(src, none, () => 'i');
  const dark = buildStyle(src, none, () => 'i', { styleName: 'dark' });
  assert.notDeepEqual(basic.layers, dark.layers);
  assert.equal(dark.sources.openmaptiles.url, 'x');
});

// --- before_layer ----------------------------------------------------------

const PATH_OVERLAY = {
  markers: [], geojson: [],
  paths: [{ coords: [[0, 0], [1, 1]], strokeColor: '#000', strokeWidth: 3, strokeOpacity: 1, fillOpacity: 0.3 }],
};

test('buildStyle: beforeLayer inserts overlays directly below that layer', () => {
  const style = buildStyle({ type: 'vector', url: 'x' }, PATH_OVERLAY, () => 'i', { beforeLayer: 'road-name' });
  const ids = style.layers.map((l) => l.id);
  assert.equal(ids.indexOf('ov-path-line-0') + 1, ids.indexOf('road-name'));
  assert.equal(ids.filter((id) => id === 'road-name').length, 1);
});

test('buildStyle: unknown beforeLayer keeps overlays on top', () => {
  const style = buildStyle({ type: 'vector', url: 'x' }, PATH_OVERLAY, () => 'i', { beforeLayer: 'no-such-layer' });
  assert.equal(style.layers[style.layers.length - 1].id, 'ov-path-line-0');
});

// --- padding ---------------------------------------------------------------

test('parsePadding: default, and 1-4 CSS-style values', () => {
  assert.deepEqual(parsePadding(undefined, 600, 400), { top: 64, right: 64, bottom: 64, left: 64 });
  assert.deepEqual(parsePadding('10', 600, 400), { top: 10, right: 10, bottom: 10, left: 10 });
  assert.deepEqual(parsePadding('10,20', 600, 400), { top: 10, right: 20, bottom: 10, left: 20 });
  assert.deepEqual(parsePadding('10,20,30', 600, 400), { top: 10, right: 20, bottom: 30, left: 20 });
  assert.deepEqual(parsePadding('10,20,30,40', 600, 400), { top: 10, right: 20, bottom: 30, left: 40 });
});

test('parsePadding: zero is honored rather than replaced by the default', () => {
  assert.deepEqual(parsePadding('0', 600, 400), { top: 0, right: 0, bottom: 0, left: 0 });
});

test('parsePadding: invalid values are rejected', () => {
  for (const bad of ['abc', '-5', '1,2,3,4,5', '10,,20', '10,x']) {
    assert.throws(() => parsePadding(bad, 600, 400), is422, bad);
  }
});

test('parsePadding: oversized padding is scaled down so drawable area remains', () => {
  const p = parsePadding('1000', 600, 400);
  assert.ok(p.top + p.bottom <= 400 - 16 + 1e-9);
  assert.ok(p.left + p.right <= 600 - 16 + 1e-9);
  const q = parsePadding('300,0,100,0', 600, 400); // keeps the 3:1 ratio
  assert.ok(Math.abs(q.top / q.bottom - 3) < 1e-9);
});

test('fitBounds: a uniform Padding object equals the numeric form', () => {
  const bbox = [-122.51, 37.70, -122.35, 37.83];
  assert.deepEqual(
    fitBounds(bbox, 600, 400, { top: 40, right: 40, bottom: 40, left: 40 }),
    fitBounds(bbox, 600, 400, 40)
  );
});

test('fitBounds: uneven padding shifts the camera away from the padded side', () => {
  const bbox = [-122.51, 37.70, -122.35, 37.83];
  const even = fitBounds(bbox, 600, 400, 20);
  // Big left padding: content moves right, so the camera center moves west.
  const left = fitBounds(bbox, 600, 400, { top: 20, right: 20, bottom: 20, left: 220 });
  assert.ok(left.center[0] < even.center[0]);
  assert.ok(left.zoom <= even.zoom);
  // Big top padding: content moves down, so the camera center moves north.
  const top = fitBounds(bbox, 600, 400, { top: 220, right: 20, bottom: 20, left: 20 });
  assert.ok(top.center[1] > even.center[1]);
});

test('fitBounds: with uneven padding the bbox lands centered in the unpadded area', () => {
  const bbox = [7.40, 43.72, 7.45, 43.75];
  const pad = { top: 10, right: 30, bottom: 50, left: 170 };
  const cam = fitBounds(bbox, 600, 400, pad);
  const world = 512 * Math.pow(2, cam.zoom);
  const x = (lon) => ((lon + 180) / 360) * world;
  const bboxCenterPx = 300 + (x((bbox[0] + bbox[2]) / 2) - x(cam.center[0]));
  const areaCenterPx = pad.left + (600 - pad.left - pad.right) / 2;
  assert.ok(Math.abs(bboxCenterPx - areaCenterPx) < 1e-6);
});

// --- Maki pin symbols ------------------------------------------------------

test('maki: known icons resolve to path data, unknown or unsafe names do not', () => {
  assert.ok(makiPaths('bus').length >= 1);
  assert.equal(hasMakiIcon('not-a-real-icon'), false);
  assert.equal(hasMakiIcon('../package'), false);
});

test('labelOrSymbol: letters and numbers are labels, icon names are symbols', () => {
  assert.deepEqual(labelOrSymbol('a'), { label: 'A' });
  assert.deepEqual(labelOrSymbol('42'), { label: '42' });
  assert.deepEqual(labelOrSymbol('Bus'), { symbol: 'bus' });
  assert.deepEqual(labelOrSymbol('abc'), { label: 'AB' }); // not an icon: truncated label
  assert.deepEqual(labelOrSymbol(undefined), {});
});

test('parseOverlays: pin with a Maki icon name', () => {
  const { markers } = parseOverlays('pin-l-airport+f00(-74,40.7)', LIMITS);
  assert.equal(markers[0].symbol, 'airport');
  assert.equal(markers[0].label, undefined);
  assert.equal(markers[0].color, '#ff0000');
});

test('parseOverlays: GeoJSON marker-symbol accepts a Maki icon name', () => {
  const g = encodeURIComponent(JSON.stringify({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [1, 2] },
    properties: { 'marker-symbol': 'cafe' },
  }));
  const { markers } = parseOverlays(`geojson(${g})`, LIMITS);
  assert.equal(markers[0].symbol, 'cafe');
});

test('buildMarkerImages: a symbol pin is a distinct image from a label or plain pin', async () => {
  const base = { lon: 0, lat: 0, kind: 'pin', size: 'm', color: '#e74c3c' };
  const markers = [{ ...base }, { ...base, label: 'BU' }, { ...base, symbol: 'bus' }];
  const { images } = await buildMarkerImages(markers, 1);
  assert.equal(images.length, 3);
  assert.ok(!images[0].data.equals(images[2].data));
  assert.ok(!images[1].data.equals(images[2].data));
});

// --- pin styles ------------------------------------------------------------

test('parsePinStyle: accepts known styles, falls back to the default, rejects others', () => {
  assert.equal(parsePinStyle(undefined, 'default'), 'default');
  assert.equal(parsePinStyle(undefined, 'classic'), 'classic');
  assert.equal(parsePinStyle('Classic', 'default'), 'classic');
  assert.throws(() => parsePinStyle('fancy', 'default'), is422);
});

test('buildMarkerImages: classic pins are the same size but a different image', async () => {
  const m = [{ lon: 0, lat: 0, kind: 'pin', size: 'm', color: '#ea4335' }];
  const def = await buildMarkerImages(m, 1);
  const classic = await buildMarkerImages(m, 1, 'classic');
  assert.equal(classic.images[0].width, def.images[0].width);
  assert.equal(classic.images[0].height, def.images[0].height);
  assert.equal(classic.images[0].anchor, 'bottom');
  assert.ok(!classic.images[0].data.equals(def.images[0].data));
  assert.notEqual(classic.iconIdFor(m[0]), def.iconIdFor(m[0]));
});

test('parseOverlays: defaultPinColor applies only to pins without a color', () => {
  const g = encodeURIComponent(JSON.stringify({ type: 'Point', coordinates: [1, 2] }));
  const { markers } = parseOverlays(`pin-s(1,2),pin-s+00f(1,2),geojson(${g})`, {
    ...LIMITS,
    defaultPinColor: PIN_DEFAULT_COLORS.classic,
  });
  assert.deepEqual(markers.map((m) => m.color), ['#ea4335', '#0000ff', '#ea4335']);
});

// --- percent-encoded delimiters -------------------------------------------

test('parseOverlays: a fully percent-encoded segment parses like the literal one', () => {
  const literal = 'pin-s-a+f00(-74,40.7),path-5+f44-0.8(_p~iF~ps|U_ulLnnqC_mqNvxq`@)';
  const expected = parseOverlays(literal, LIMITS);
  // JS encodeURIComponent: "," and "+" escaped, parentheses left literal
  assert.deepEqual(parseOverlays(encodeURIComponent(literal), LIMITS), expected);
  // stricter encoders escape the parentheses as well
  const strict = encodeURIComponent(literal).replace(/\(/g, '%28').replace(/\)/g, '%29');
  assert.deepEqual(parseOverlays(strict, LIMITS), expected);
});

test('parseOverlays: fully encoded GeoJSON (JSON encoded once) parses', () => {
  const json = JSON.stringify({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, properties: { note: '100%' } });
  const { geojson } = parseOverlays(encodeURIComponent(`geojson(${json})`), LIMITS);
  assert.equal(geojson[0].data.features[0].properties.note, '100%');
});

test('parseOverlays: encoded comma inside literal parentheses', () => {
  const { markers } = parseOverlays('pin-s(-74%2C40.7)', LIMITS);
  assert.deepEqual([markers[0].lon, markers[0].lat], [-74, 40.7]);
});

test('parseOverlays: malformed percent-encoding is a 422, not a crash', () => {
  assert.throws(() => parseOverlays('path-5(%E0%A4%A)', LIMITS), is422);
  assert.throws(() => parseOverlays('pin-s%28%ZZ%29', LIMITS), is422);
});
