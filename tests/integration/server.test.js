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
  assert.equal(body.status, 'ok');
  assert.equal(body.mode, 'self-hosted (mbtiles)');
  assert.deepEqual(body.renders, { active: 0, queued: 0, limit: 4, queueLimit: 64 });
  assert.equal(typeof body.maps, 'number');
  assert.equal(body.cache.limitBytes, 64 * 1024 * 1024);
  assert.ok(body.memory.rssBytes > 0);
});

// --- lean / predictable operation -----------------------------------------

test('MAX_PIXELS rejects images over the pixel budget, counting @2x', async (t) => {
  const s = await spawnServer({ MAX_PIXELS: '100000' });
  t.after(() => s.stop());
  assert.equal((await fetch(`${s.base}/static/${MONACO}/300x200`)).status, 200); // 60k px
  const big = await fetch(`${s.base}/static/${MONACO}/300x200@2x`); // 240k px
  assert.equal(big.status, 422);
  assert.match((await big.json()).message, /exceeds the limit of 100000/);
});

test('POOL_SIZE=1 with MAX_QUEUE=0 sheds concurrent requests with 503 + Retry-After', async (t) => {
  const s = await spawnServer({ POOL_SIZE: '1', MAX_QUEUE: '0' });
  t.after(() => s.stop());
  const url = `${s.base}/static/${MONACO}/800x800@2x`;
  const all = await Promise.all(Array.from({ length: 6 }, () => fetch(url)));
  const ok = all.filter((r) => r.status === 200);
  const shed = all.filter((r) => r.status === 503);
  assert.equal(ok.length + shed.length, 6);
  assert.ok(ok.length >= 1, 'at least one request renders');
  assert.ok(shed.length >= 1, 'at least one request is shed');
  assert.equal(shed[0].headers.get('retry-after'), '5');
  assert.match((await shed[0].json()).message, /capacity/);
  await Promise.all(all.map((r) => r.arrayBuffer().catch(() => {})));
  // The server recovers as soon as the slot frees up.
  assert.equal((await fetch(url)).status, 200);
  const health = await (await fetch(`${s.base}/health`)).json();
  assert.deepEqual(health.renders, { active: 0, queued: 0, limit: 1, queueLimit: 0 });
});

test('a queued request waits its turn and gets a 503 after QUEUE_TIMEOUT_MS', async (t) => {
  const s = await spawnServer({ POOL_SIZE: '1', MAX_QUEUE: '8', QUEUE_TIMEOUT_MS: '1' });
  t.after(() => s.stop());
  const url = `${s.base}/static/${MONACO}/800x800@2x`;
  const all = await Promise.all(Array.from({ length: 4 }, () => fetch(url)));
  const statuses = all.map((r) => r.status).sort();
  assert.equal(statuses[0], 200);
  assert.ok(statuses.includes(503));
  const timedOut = all.find((r) => r.status === 503);
  assert.match((await timedOut.json()).message, /Timed out/);
});

test('queued requests all render when the queue is long enough', async (t) => {
  const s = await spawnServer({ POOL_SIZE: '1', MAX_QUEUE: '8' });
  t.after(() => s.stop());
  const urls = Array.from({ length: 6 }, (_, i) =>
    `${s.base}/static/${MONACO}/200x150${i % 2 ? '@2x' : ''}`);
  const all = await Promise.all(urls.map((u) => fetch(u)));
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  // 1x and @2x share the single slot, so only one native map is ever alive.
  const health = await (await fetch(`${s.base}/health`)).json();
  assert.equal(health.maps, 1);
});

test('MAP_MAX_RENDERS=1 recycles the map and still renders identical images', async (t) => {
  const s = await spawnServer({ POOL_SIZE: '1', MAP_MAX_RENDERS: '1', CACHE_MAX_MB: '0' });
  t.after(() => s.stop());
  const url = `/static/pin-l(7.4246,43.7384)/${MONACO}/300x200`;
  const a = await png(`${s.base}${url}`);
  const b = await png(`${s.base}${url}`);
  const c = await png(`${s.base}${url}`);
  assert.ok(a.equals(b) && b.equals(c));
  assert.ok(a.equals(await png(`${server.base}${url}`)), 'same image as a pooled server');
  const health = await (await fetch(`${s.base}/health`)).json();
  assert.equal(health.maps, 0);
  assert.equal(health.cache.limitBytes, 0);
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

// --- Mapbox Static Images API compatibility --------------------------------

async function png(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200, `${url} -> ${res.status}`);
  assert.equal(res.headers.get('content-type'), 'image/png');
  return Buffer.from(await res.arrayBuffer());
}

test('Mapbox route: /styles/v1/{user}/{style}/static/... renders, access_token ignored', async () => {
  const buf = await png(`${server.base}/styles/v1/mapbox/streets-v12/static/${MONACO}/300x200?access_token=pk.test`);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

test('Mapbox route: style id selects the style per request', async () => {
  const dark = await png(`${server.base}/styles/v1/mapbox/dark-v11/static/${MONACO}/300x200`);
  const light = await png(`${server.base}/styles/v1/mapbox/light-v11/static/${MONACO}/300x200`);
  const native = await png(`${server.base}/static/${MONACO}/300x200`);
  assert.ok(!dark.equals(light));
  assert.ok(light.equals(native)); // light -> basic, the default style
});

test('Mapbox route: unknown style id falls back to the default style', async () => {
  const unknown = await png(`${server.base}/styles/v1/someone/cjabc123/static/${MONACO}/300x200`);
  const native = await png(`${server.base}/static/${MONACO}/300x200`);
  assert.ok(unknown.equals(native));
});

test('Mapbox route: overlays, auto position and @2x work the same', async () => {
  await png(`${server.base}/styles/v1/mapbox/outdoors-v12/static/pin-s-a+9ed4bd(7.42,43.73),pin-l-b+000(7.43,43.74)/auto/400x300@2x`);
});

test('Mapbox route: missing position/size is a 404 JSON error', async () => {
  const res = await fetch(`${server.base}/styles/v1/mapbox/streets-v12/static/300x200`);
  assert.equal(res.status, 404);
  assert.ok((await res.json()).message);
});

test('pin with a Maki icon renders differently from a plain pin', async () => {
  const icon = await png(`${server.base}/static/pin-l-harbor+2980b9(7.4246,43.7384)/${MONACO}/300x200`);
  const plain = await png(`${server.base}/static/pin-l+2980b9(7.4246,43.7384)/${MONACO}/300x200`);
  assert.ok(!icon.equals(plain));
});

test('pin_style=classic renders a different pin; an unknown style is a 422', async () => {
  const url = `${server.base}/static/pin-l(7.4246,43.7384)/${MONACO}/300x200`;
  const def = await png(url);
  const classic = await png(`${url}?pin_style=classic`);
  assert.ok(!def.equals(classic));
  const bad = await fetch(`${url}?pin_style=fancy`);
  assert.equal(bad.status, 422);
});

test('PIN_STYLE sets the server default pin style', async (t) => {
  const s = await spawnServer({ PIN_STYLE: 'classic' });
  t.after(() => s.stop());
  const path = `/static/pin-l(7.4246,43.7384)/${MONACO}/300x200`;
  const viaEnv = await png(`${s.base}${path}`);
  const viaQuery = await png(`${server.base}${path}?pin_style=classic`);
  assert.ok(viaEnv.equals(viaQuery));
});

test('padding accepts CSS-style multiple values and changes the framing', async () => {
  const overlay = 'pin-s(7.41,43.73),pin-s(7.44,43.75)';
  const even = await png(`${server.base}/static/${overlay}/auto/400x300?padding=20`);
  const uneven = await png(`${server.base}/static/${overlay}/auto/400x300?padding=20,20,20,200`);
  assert.ok(!even.equals(uneven));
});

test('422 on an invalid padding value', async () => {
  const res = await fetch(`${server.base}/static/pin-s(7.41,43.73)/auto/400x300?padding=abc`);
  assert.equal(res.status, 422);
});

test('before_layer draws overlays under the named layer', async () => {
  const overlay = 'path-20+f00-1(' + encodeURIComponent('_wziGwvgl@_ibE_ibE') + ')';
  const onTop = await png(`${server.base}/static/${overlay}/${MONACO}/400x300`);
  const under = await png(`${server.base}/static/${overlay}/${MONACO}/400x300?before_layer=building`);
  const unknown = await png(`${server.base}/static/${overlay}/${MONACO}/400x300?before_layer=nope`);
  assert.ok(!onTop.equals(under));
  assert.ok(onTop.equals(unknown));
});

test('a fully percent-encoded overlay segment renders', async () => {
  await png(`${server.base}/static/${encodeURIComponent('pin-s-a+f00(7.4246,43.7384)')}/auto/300x200`);
});

test('422 (not 500) on malformed percent-encoding', async () => {
  const res = await fetch(`${server.base}/static/path-5(%E0%A4%A)/auto/300x200`);
  assert.equal(res.status, 422);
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
