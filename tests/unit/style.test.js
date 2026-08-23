'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSource, buildStyle } = require('../../dist/style');
const { MBTiles } = require('../../dist/mbtiles');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'monaco.mbtiles');
const EMPTY_OVERLAYS = { markers: [], paths: [], geojson: [] };
const noIcon = () => 'unused';

test('buildSource: remote mode (no mbtiles) uses the configured TileJSON URL', () => {
  const source = buildSource(null);
  assert.equal(source.type, 'vector');
  assert.ok(typeof source.url === 'string' && source.url.length > 0);
});

test('buildSource: mbtiles mode points at the local tile scheme with real metadata', () => {
  const mbtiles = new MBTiles(FIXTURE);
  const source = buildSource(mbtiles);
  assert.equal(source.type, 'vector');
  assert.deepEqual(source.tiles, ['mbtiles://tiles/{z}/{x}/{y}.pbf']);
  assert.equal(source.minzoom, mbtiles.metadata.minzoom);
  assert.equal(source.maxzoom, mbtiles.metadata.maxzoom);
});

test('buildStyle: with no overlays, only swaps the tile source', () => {
  const style = buildStyle({ type: 'vector', url: 'x' }, EMPTY_OVERLAYS, noIcon);
  assert.equal(style.sources.openmaptiles.url, 'x');
  assert.ok(!Object.keys(style.sources).some((id) => id.startsWith('ov-')));
  assert.ok(!style.layers.some((l) => l.id.startsWith('ov-')));
});

test('buildStyle: open path without fill gets a line layer only', () => {
  const overlays = {
    markers: [], geojson: [],
    paths: [{ coords: [[0, 0], [1, 1], [2, 0]], strokeColor: '#3887be', strokeWidth: 5, strokeOpacity: 1, fillOpacity: 0.33 }],
  };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, noIcon);
  assert.ok(style.layers.some((l) => l.id === 'ov-path-line-0'));
  assert.ok(!style.layers.some((l) => l.id === 'ov-path-fill-0'));
  assert.equal(style.sources['ov-path-0'].data.geometry.type, 'LineString');
});

test('buildStyle: closed path with fill becomes a polygon with fill + line layers', () => {
  const coords = [[0, 0], [1, 1], [2, 0], [0, 0]]; // already closed
  const overlays = {
    markers: [], geojson: [],
    paths: [{ coords, strokeColor: '#000', strokeWidth: 3, strokeOpacity: 1, fillColor: '#0a0', fillOpacity: 0.3 }],
  };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, noIcon);
  const src = style.sources['ov-path-0'];
  assert.equal(src.data.geometry.type, 'Polygon');
  assert.equal(src.data.geometry.coordinates[0].length, 4); // not re-closed/duplicated
  assert.ok(style.layers.some((l) => l.id === 'ov-path-fill-0'));
  assert.ok(style.layers.some((l) => l.id === 'ov-path-line-0'));
});

test('buildStyle: an open ring with fill gets auto-closed', () => {
  const overlays = {
    markers: [], geojson: [],
    paths: [{ coords: [[0, 0], [1, 1], [2, 0]], strokeColor: '#000', strokeWidth: 3, strokeOpacity: 1, fillColor: '#0a0', fillOpacity: 0.3 }],
  };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, noIcon);
  const ring = style.sources['ov-path-0'].data.geometry.coordinates[0];
  assert.equal(ring.length, 4);
  assert.deepEqual(ring[0], ring[3]);
});

test('buildStyle: strokeWidth 0 omits the line layer', () => {
  const overlays = {
    markers: [], geojson: [],
    paths: [{ coords: [[0, 0], [1, 1], [2, 0], [0, 0]], strokeColor: '#000', strokeWidth: 0, strokeOpacity: 1, fillColor: '#0a0', fillOpacity: 0.3 }],
  };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, noIcon);
  assert.ok(!style.layers.some((l) => l.id === 'ov-path-line-0'));
  assert.ok(style.layers.some((l) => l.id === 'ov-path-fill-0'));
});

test('buildStyle: geojson overlay with no remaining features is skipped entirely', () => {
  const overlays = { markers: [], paths: [], geojson: [{ data: { type: 'FeatureCollection', features: [] } }] };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, noIcon);
  assert.equal(style.sources['ov-geojson-0'], undefined);
});

test('buildStyle: geojson overlay with features adds fill + line layers using simplestyle coalesce', () => {
  const overlays = {
    markers: [], paths: [],
    geojson: [{
      data: {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] }, properties: {} }],
      },
    }],
  };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, noIcon);
  assert.ok(style.sources['ov-geojson-0']);
  const line = style.layers.find((l) => l.id === 'ov-geojson-line-0');
  assert.deepEqual(line.paint['line-color'], ['coalesce', ['get', 'stroke'], '#3887be']);
});

test('buildStyle: markers add a source and two anchor-filtered symbol layers', () => {
  const overlays = { paths: [], geojson: [], markers: [{ lon: 1, lat: 2, kind: 'pin', size: 'm', color: '#000' }] };
  const style = buildStyle({ type: 'vector', url: 'x' }, overlays, (m) => `icon-${m.color}`);
  assert.equal(style.sources['ov-markers'].data.features[0].properties.icon, 'icon-#000');
  assert.equal(style.sources['ov-markers'].data.features[0].properties.anchor, 'bottom');
  const centerLayer = style.layers.find((l) => l.id === 'ov-markers-center');
  const bottomLayer = style.layers.find((l) => l.id === 'ov-markers-bottom');
  assert.deepEqual(centerLayer.filter, ['==', ['get', 'anchor'], 'center']);
  assert.deepEqual(bottomLayer.filter, ['==', ['get', 'anchor'], 'bottom']);
});

test('buildStyle: overlay layers are appended after the base style layers', () => {
  const base = { type: 'vector', url: 'x' };
  const plain = buildStyle(base, EMPTY_OVERLAYS, noIcon);
  const baseLayerIds = plain.layers.map((l) => l.id);
  const overlays = { paths: [], geojson: [], markers: [{ lon: 1, lat: 2, kind: 'pin', size: 'm', color: '#000' }] };
  const withOverlay = buildStyle(base, overlays, (m) => `icon-${m.color}`);
  assert.deepEqual(withOverlay.layers.slice(0, baseLayerIds.length).map((l) => l.id), baseLayerIds);
  assert.ok(withOverlay.layers.length > baseLayerIds.length);
});
