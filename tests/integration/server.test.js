'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const DIST_INDEX = path.join(__dirname, '..', '..', 'dist', 'index.js');
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'monaco.mbtiles').replace(/\\/g, '/');
const MONACO = '7.4246,43.7384,14';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(base, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch {
      // server not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server at ${base} never became healthy`);
}

/** Spawns the built server against the Monaco fixture (Mode B) with extra env overrides. */
async function spawnServer(extraEnv) {
  const port = await getFreePort();
  const child = spawn(process.execPath, [DIST_INDEX], {
    env: { ...process.env, PORT: String(port), TILES_URL: `mbtiles://${FIXTURE}`, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(base);
  } catch (e) {
    child.kill();
    throw new Error(`${e.message}\nstderr:\n${stderr}`);
  }
  return {
    base,
    stop: () => new Promise((resolve) => { child.once('exit', resolve); child.kill(); }),
  };
}

let server;

before(async () => {
  server = await spawnServer({});
});

after(async () => {
  if (server) await server.stop();
});

test('/health reports self-hosted mbtiles mode', async () => {
  const res = await fetch(`${server.base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { status: 'ok', mode: 'self-hosted (mbtiles)' });
});

test('renders a basic PNG at a real Monaco location', async () => {
  const res = await fetch(`${server.base}/static/${MONACO}/300x200`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.length > 0);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a'); // PNG magic bytes
});

test('renders a retina @2x PNG', async () => {
  const res = await fetch(`${server.base}/static/${MONACO}/300x200@2x`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('renders a bounding box position', async () => {
  const res = await fetch(`${server.base}/static/[7.40,43.72,7.45,43.75]/400x300`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('renders auto-fit around a pin overlay', async () => {
  const res = await fetch(`${server.base}/static/pin-l+e74c3c(7.4246,43.7384)/auto/400x300`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('renders a path overlay', async () => {
  const res = await fetch(`${server.base}/static/path-5+f44-0.8(_p~iF~ps|U_ulLnnqC_mqNvxq%60@)/auto/400x300`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('renders a geojson overlay', async () => {
  const geojson = encodeURIComponent(JSON.stringify({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [7.4246, 43.7384] },
    properties: { 'marker-color': '#e74c3c', 'marker-size': 'large', 'marker-symbol': 'M' },
  }));
  const res = await fetch(`${server.base}/static/geojson(${geojson})/auto/400x300`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('?attribution=false suppresses the attribution overlay (smaller than default)', async () => {
  const withAttr = await fetch(`${server.base}/static/${MONACO}/300x200`);
  const withoutAttr = await fetch(`${server.base}/static/${MONACO}/300x200?attribution=false`);
  assert.equal(withoutAttr.status, 200);
  const a = Buffer.from(await withAttr.arrayBuffer());
  const b = Buffer.from(await withoutAttr.arrayBuffer());
  assert.notEqual(a.length, b.length);
});

test('404 on an unknown route', async () => {
  const res = await fetch(`${server.base}/foo`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).message, 'Not found. Try /static/{lon},{lat},{zoom}/{w}x{h}');
});

test('422 on out-of-range coordinates', async () => {
  const res = await fetch(`${server.base}/static/999,999,12/600x400`);
  assert.equal(res.status, 422);
});

test('422 on zero-size dimensions', async () => {
  const res = await fetch(`${server.base}/static/${MONACO}/0x0`);
  assert.equal(res.status, 422);
});

test('422 on dimensions over MAX_DIM', async () => {
  const res = await fetch(`${server.base}/static/${MONACO}/5000x5000`);
  assert.equal(res.status, 422);
});

test('422 on "auto" position with no overlays', async () => {
  const res = await fetch(`${server.base}/static/auto/600x400`);
  assert.equal(res.status, 422);
});

test('403 on a url- marker icon when ALLOW_REMOTE_ICONS=false', async (t) => {
  const restricted = await spawnServer({ ALLOW_REMOTE_ICONS: 'false' });
  t.after(() => restricted.stop());
  const res = await fetch(`${restricted.base}/static/url-https%3A%2F%2Fexample.com%2Ficon.png(${MONACO.split(',').slice(0, 2).join(',')})/auto/300x200`);
  assert.equal(res.status, 403);
});
