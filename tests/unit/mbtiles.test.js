'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { MBTiles } = require('../../dist/mbtiles');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'monaco.mbtiles');

test('MBTiles: throws a clear error for a missing file', () => {
  assert.throws(
    () => new MBTiles(path.join(__dirname, 'does-not-exist.mbtiles')),
    /MBTiles file not found/
  );
});

test('MBTiles: parses metadata (zoom range, format)', () => {
  const mbtiles = new MBTiles(FIXTURE);
  assert.ok(Number.isFinite(mbtiles.metadata.minzoom));
  assert.ok(Number.isFinite(mbtiles.metadata.maxzoom));
  assert.ok(mbtiles.metadata.maxzoom >= mbtiles.metadata.minzoom);
  assert.equal(mbtiles.metadata.format, 'pbf');
});

test('MBTiles: getTile returns a decompressed buffer for a real tile (TMS row flip verified)', () => {
  // Read one real row directly so the test doesn't depend on which tiles
  // the Monaco extract happens to contain.
  const raw = new Database(FIXTURE, { readonly: true, fileMustExist: true });
  const row = raw.prepare('SELECT zoom_level, tile_column, tile_row FROM tiles LIMIT 1').get();
  raw.close();
  assert.ok(row, 'fixture must contain at least one tile');

  const mbtiles = new MBTiles(FIXTURE);
  const xyzY = (1 << row.zoom_level) - 1 - row.tile_row; // MBTiles stores TMS, getTile takes XYZ
  const tile = mbtiles.getTile(row.zoom_level, row.tile_column, xyzY);
  assert.ok(Buffer.isBuffer(tile));
  assert.ok(tile.length > 0);
});

test('MBTiles: getTile returns null for an absent tile', () => {
  const mbtiles = new MBTiles(FIXTURE);
  assert.equal(mbtiles.getTile(0, 999, 999), null);
});
