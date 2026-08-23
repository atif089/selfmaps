'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const sharp = require('sharp');
const { HttpError } = require('../../dist/overlays');
const { buildMarkerImages } = require('../../dist/markers');

function pin(overrides) {
  return { lon: 0, lat: 0, kind: 'pin', size: 'm', color: '#e74c3c', label: undefined, ...overrides };
}

test('buildMarkerImages: pin raster dimensions scale with size and pixel ratio', async () => {
  const { images } = await buildMarkerImages([pin({ size: 'm' })], 1);
  assert.equal(images.length, 1);
  assert.equal(images[0].width, 27); // PIN_W * 1.0 * 1
  assert.equal(images[0].height, 41); // PIN_H * 1.0 * 1
  assert.equal(images[0].data.length, images[0].width * images[0].height * 4);
  assert.equal(images[0].anchor, 'bottom');
});

test('buildMarkerImages: larger size and @2x scale the raster up', async () => {
  const { images } = await buildMarkerImages([pin({ size: 'l' })], 2);
  assert.equal(images[0].width, Math.round(27 * 1.3 * 2));
  assert.equal(images[0].height, Math.round(41 * 1.3 * 2));
  assert.equal(images[0].data.length, images[0].width * images[0].height * 4);
});

test('buildMarkerImages: identical pins are deduplicated into one image', async () => {
  const markers = [pin({ lon: 1, lat: 1 }), pin({ lon: 2, lat: 2 })];
  const { images, iconIdFor } = await buildMarkerImages(markers, 1);
  assert.equal(images.length, 1);
  assert.equal(iconIdFor(markers[0]), iconIdFor(markers[1]));
});

test('buildMarkerImages: different color/size/label produce distinct images', async () => {
  const markers = [pin({ color: '#e74c3c' }), pin({ color: '#2980b9' }), pin({ size: 'l' }), pin({ label: 'A' })];
  const { images } = await buildMarkerImages(markers, 1);
  assert.equal(images.length, 4);
});

// --- url- icon markers: served from a throwaway local HTTP server, no real network needed ---

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('buildMarkerImages: fetches and rasterizes a remote icon', async (t) => {
  const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  const server = await startServer((_req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); });
  t.after(() => server.close());
  const { port } = server.address();

  const marker = { lon: 0, lat: 0, kind: 'icon', size: 'm', color: '#000', iconUrl: `http://127.0.0.1:${port}/icon.png` };
  const { images } = await buildMarkerImages([marker], 1);
  assert.equal(images.length, 1);
  assert.equal(images[0].anchor, 'center');
  assert.equal(images[0].width, 4);
  assert.equal(images[0].height, 4);
  assert.equal(images[0].data.length, 4 * 4 * 4);
});

test('buildMarkerImages: non-2xx icon response is rejected', async (t) => {
  const server = await startServer((_req, res) => { res.writeHead(404); res.end('nope'); });
  t.after(() => server.close());
  const { port } = server.address();
  const marker = { lon: 0, lat: 0, kind: 'icon', size: 'm', color: '#000', iconUrl: `http://127.0.0.1:${port}/missing.png` };
  await assert.rejects(
    buildMarkerImages([marker], 1),
    (e) => e instanceof HttpError && e.status === 422 && /HTTP 404/.test(e.message)
  );
});

test('buildMarkerImages: oversized icon response is rejected', async (t) => {
  const big = Buffer.alloc(3 * 1024 * 1024); // over the 2MB remoteIconMaxBytes limit
  const server = await startServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(big); });
  t.after(() => server.close());
  const { port } = server.address();
  const marker = { lon: 0, lat: 0, kind: 'icon', size: 'm', color: '#000', iconUrl: `http://127.0.0.1:${port}/big.bin` };
  await assert.rejects(
    buildMarkerImages([marker], 1),
    (e) => e instanceof HttpError && e.status === 422 && /exceeds/.test(e.message)
  );
});

test('buildMarkerImages: unreachable icon host is rejected', async () => {
  const marker = { lon: 0, lat: 0, kind: 'icon', size: 'm', color: '#000', iconUrl: 'http://127.0.0.1:1/unreachable.png' };
  await assert.rejects(
    buildMarkerImages([marker], 1),
    (e) => e instanceof HttpError && e.status === 422 && /Failed to fetch marker icon/.test(e.message)
  );
});
