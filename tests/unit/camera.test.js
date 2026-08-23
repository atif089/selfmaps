'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { HttpError } = require('../../dist/overlays');
const { parsePosition, overlayBounds, fitBounds, resolveCamera } = require('../../dist/camera');

const EMPTY_OVERLAYS = { markers: [], paths: [], geojson: [] };

test('parsePosition: "auto"', () => {
  assert.deepEqual(parsePosition('auto'), { mode: 'auto' });
});

test('parsePosition: bounding box', () => {
  const spec = parsePosition('[-122.51,37.70,-122.35,37.83]');
  assert.equal(spec.mode, 'bbox');
  assert.deepEqual(spec.bbox, [-122.51, 37.70, -122.35, 37.83]);
});

test('parsePosition: malformed bounding box rejected', () => {
  assert.throws(() => parsePosition('[-122.51,37.70,-122.35]'), (e) => e instanceof HttpError && e.status === 422);
});

test('parsePosition: explicit lon,lat,zoom', () => {
  const spec = parsePosition('-97.75,30.26,12');
  assert.equal(spec.mode, 'explicit');
  assert.deepEqual(spec.camera.center, [-97.75, 30.26]);
  assert.equal(spec.camera.zoom, 12);
  assert.equal(spec.camera.bearing, 0);
  assert.equal(spec.camera.pitch, 0);
});

test('parsePosition: bearing wraps into [0, 360)', () => {
  const spec = parsePosition('-97.75,30.26,12,400,10');
  assert.equal(spec.camera.bearing, 40);
});

test('parsePosition: zoom and pitch clamp to valid ranges', () => {
  assert.equal(parsePosition('-97.75,30.26,-5').camera.zoom, 0);
  assert.equal(parsePosition('-97.75,30.26,99').camera.zoom, 22);
  assert.equal(parsePosition('-97.75,30.26,12,0,999').camera.pitch, 60);
});

test('parsePosition: out-of-range coordinates rejected', () => {
  assert.throws(() => parsePosition('999,999,12'), (e) => e instanceof HttpError && e.status === 422);
});

test('parsePosition: wrong segment count rejected', () => {
  assert.throws(() => parsePosition('-97.75,30.26'), (e) => e instanceof HttpError && e.status === 422);
});

test('overlayBounds: undefined with no overlays', () => {
  assert.equal(overlayBounds(EMPTY_OVERLAYS), undefined);
});

test('overlayBounds: covers markers, paths, and geojson geometries', () => {
  const overlays = {
    markers: [{ lon: -10, lat: 5 }],
    paths: [{ coords: [[0, 0], [10, 10]] }],
    geojson: [{
      data: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[-20, -5], [20, 15], [0, 0], [-20, -5]]] }, properties: {} },
        ],
      },
    }],
  };
  const bounds = overlayBounds(overlays);
  assert.deepEqual(bounds, [-20, -5, 20, 15]);
});

test('overlayBounds: handles GeometryCollection', () => {
  const overlays = {
    markers: [], paths: [],
    geojson: [{
      data: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [3, 4] }] },
          properties: {},
        }],
      },
    }],
  };
  assert.deepEqual(overlayBounds(overlays), [3, 4, 3, 4]);
});

test('fitBounds: a single point uses a fixed zoom', () => {
  const cam = fitBounds([10, 10, 10, 10], 600, 400, 64);
  assert.equal(cam.zoom, 14);
  assert.ok(Math.abs(cam.center[0] - 10) < 1e-6);
  assert.ok(Math.abs(cam.center[1] - 10) < 1e-6);
});

test('fitBounds: a real bbox produces a finite zoom within [0, 18] and a centered camera', () => {
  const cam = fitBounds([-122.51, 37.70, -122.35, 37.83], 600, 400, 64);
  assert.ok(Number.isFinite(cam.zoom));
  assert.ok(cam.zoom >= 0 && cam.zoom <= 18);
  assert.ok(cam.center[0] > -122.51 && cam.center[0] < -122.35);
  assert.ok(cam.center[1] > 37.70 && cam.center[1] < 37.83);
});

test('fitBounds: more padding leaves less room, so zoom decreases', () => {
  const bbox = [-122.51, 37.70, -122.35, 37.83];
  const tight = fitBounds(bbox, 600, 400, 10);
  const padded = fitBounds(bbox, 600, 400, 150);
  assert.ok(padded.zoom < tight.zoom);
});

test('resolveCamera: explicit mode returns the parsed camera as-is', () => {
  const spec = parsePosition('-97.75,30.26,12');
  const cam = resolveCamera(spec, EMPTY_OVERLAYS, 600, 400, 64);
  assert.equal(cam, spec.camera);
});

test('resolveCamera: bbox mode fits the given box', () => {
  const spec = parsePosition('[-122.51,37.70,-122.35,37.83]');
  const cam = resolveCamera(spec, EMPTY_OVERLAYS, 600, 400, 64);
  assert.ok(Number.isFinite(cam.zoom));
});

test('resolveCamera: auto mode fits overlay bounds', () => {
  const overlays = { markers: [{ lon: -74, lat: 40.7 }], paths: [], geojson: [] };
  const cam = resolveCamera({ mode: 'auto' }, overlays, 600, 400, 64);
  assert.equal(cam.zoom, 14); // single point
});

test('resolveCamera: auto mode with no overlays is rejected', () => {
  assert.throws(
    () => resolveCamera({ mode: 'auto' }, EMPTY_OVERLAYS, 600, 400, 64),
    (e) => e instanceof HttpError && e.status === 422
  );
});
