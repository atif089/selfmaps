'use strict';

// Limits that keep the server's resource use predictable: the request
// limiter, the byte-bounded tile cache and the capped body reader.

const test = require('node:test');
const assert = require('node:assert/strict');

const { Limiter } = require('../../dist/limiter');
const { ByteLru, readCapped } = require('../../dist/cache');

const is503 = (e) => e.status === 503;
const tick = () => new Promise((r) => setImmediate(r));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// --- Limiter ---------------------------------------------------------------

test('Limiter: never runs more than maxActive jobs at once', async () => {
  const lim = new Limiter(2, 10, 1000);
  let running = 0;
  let peak = 0;
  const job = async () => {
    running++;
    peak = Math.max(peak, running);
    await tick();
    await tick();
    running--;
  };
  await Promise.all(Array.from({ length: 9 }, () => lim.run(job)));
  assert.equal(peak, 2);
  assert.deepEqual(lim.stats, { active: 0, queued: 0, limit: 2, queueLimit: 10 });
});

test('Limiter: rejects with 503 once the queue is full', async () => {
  const lim = new Limiter(1, 1, 1000);
  const gate = deferred();
  const first = lim.run(() => gate.promise);
  const second = lim.run(async () => 'second');
  assert.deepEqual({ active: lim.stats.active, queued: lim.stats.queued }, { active: 1, queued: 1 });
  await assert.rejects(lim.run(async () => 'third'), is503);
  gate.resolve('first');
  assert.equal(await first, 'first');
  assert.equal(await second, 'second');
  assert.equal(lim.stats.active, 0);
});

test('Limiter: maxQueue 0 refuses immediately when busy', async () => {
  const lim = new Limiter(1, 0, 1000);
  const gate = deferred();
  const first = lim.run(() => gate.promise);
  await assert.rejects(lim.run(async () => 1), is503);
  gate.resolve();
  await first;
  assert.equal(await lim.run(async () => 'ok'), 'ok');
});

test('Limiter: a queued job times out with 503 and leaves the queue', async () => {
  const lim = new Limiter(1, 5, 20);
  const gate = deferred();
  const first = lim.run(() => gate.promise);
  let ran = false;
  await assert.rejects(lim.run(async () => { ran = true; }), is503);
  assert.equal(lim.stats.queued, 0);
  gate.resolve();
  await first;
  assert.equal(ran, false);
  assert.equal(lim.stats.active, 0);
});

test('Limiter: a failing job frees its slot', async () => {
  const lim = new Limiter(1, 0, 1000);
  await assert.rejects(lim.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(lim.stats.active, 0);
  assert.equal(await lim.run(async () => 'ok'), 'ok');
});

// --- ByteLru ---------------------------------------------------------------

test('ByteLru: stays within its byte budget, evicting least recently used', () => {
  const lru = new ByteLru(100);
  lru.set('a', Buffer.alloc(40));
  lru.set('b', Buffer.alloc(40));
  assert.ok(lru.get('a')); // a is now the most recent
  lru.set('c', Buffer.alloc(40));
  assert.equal(lru.get('b'), undefined);
  assert.ok(lru.get('a'));
  assert.ok(lru.get('c'));
  assert.equal(lru.bytes, 82); // 2 x (40 bytes + 1-char key)
  assert.equal(lru.entries, 2);
});

test('ByteLru: replacing a key does not double count', () => {
  const lru = new ByteLru(100);
  lru.set('a', Buffer.alloc(60));
  lru.set('a', Buffer.alloc(30));
  assert.equal(lru.bytes, 31);
  assert.equal(lru.entries, 1);
});

test('ByteLru: empty buffers still cost their key, so they are evicted too', () => {
  const lru = new ByteLru(50);
  for (let i = 0; i < 100; i++) lru.set(`key-${String(i).padStart(4, '0')}`, Buffer.alloc(0));
  assert.equal(lru.entries, 6); // 8-char keys in a 50-byte budget
  assert.ok(lru.bytes <= 50);
});

test('ByteLru: a budget of 0 keeps nothing, and oversized items are skipped', () => {
  const off = new ByteLru(0);
  off.set('a', Buffer.alloc(1));
  off.set('empty', Buffer.alloc(0));
  assert.equal(off.get('a'), undefined);
  assert.equal(off.get('empty'), undefined);
  assert.equal(off.entries, 0);
  assert.equal(off.bytes, 0);

  const small = new ByteLru(10);
  small.set('ok', Buffer.alloc(5));
  small.set('big', Buffer.alloc(8));
  assert.equal(small.get('big'), undefined);
  assert.ok(small.get('ok'));
});

// --- readCapped ------------------------------------------------------------

test('readCapped: returns the body when within the limit', async () => {
  const buf = await readCapped(new Response(Buffer.alloc(1000, 7)), 1000);
  assert.equal(buf.length, 1000);
  assert.equal(buf[999], 7);
});

test('readCapped: gives up on a declared content-length over the limit', async () => {
  const res = new Response('x', { headers: { 'content-length': '5000' } });
  assert.equal(await readCapped(res, 1000), null);
});

test('readCapped: stops reading a stream that runs past the limit', async () => {
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(400));
    },
  });
  assert.equal(await readCapped(new Response(stream), 1000), null);
  assert.ok(pulled < 10, `read ${pulled} chunks`);
});

test('readCapped: an empty body is an empty buffer', async () => {
  const buf = await readCapped(new Response(null, { status: 200 }), 10);
  assert.equal(buf.length, 0);
});
