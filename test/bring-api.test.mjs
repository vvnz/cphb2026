// Run: node --test test/bring-api.test.mjs
// Exercises api/bring.mjs directly (no server, no network) against the
// in-memory store that is used automatically when no store env vars are set.

import test from 'node:test';
import assert from 'node:assert/strict';

for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL', 'VERCEL_ENV', 'NODE_ENV', 'BRING_ADMIN_SECRET']) delete process.env[k];

const { default: api } = await import('../api/bring.mjs');

const ORIGIN = 'https://cphb.vercel.app';
const SECRET = 'test-secret-0123456789abcdef';
let ipCounter = 0;

function reset() {
  delete globalThis.__bringLocalStore;
  delete process.env.VERCEL;
  process.env.BRING_ADMIN_SECRET = SECRET;
}

// Each call comes from a fresh IP unless one is given, so only the
// rate-limit test trips the limiter.
async function call(method, body, opts = {}) {
  const headers = { 'x-real-ip': opts.ip || `10.0.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}` };
  if (opts.origin !== null) headers.origin = opts.origin || ORIGIN;
  if (body !== undefined) headers['content-type'] = opts.type || 'application/json';
  Object.assign(headers, opts.headers);
  const res = await api.fetch(new Request(ORIGIN + '/api/bring' + (opts.query || ''), {
    method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  }));
  const data = await res.json();
  return { status: res.status, data, headers: res.headers };
}
const admin = (method, query, body, secret = SECRET) =>
  call(method, body, { query, origin: null, headers: secret ? { authorization: `Bearer ${secret}` } : {} });

test('list / add / update / delete', async () => {
  reset();
  let r = await call('GET');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { v: 0, rows: [] });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('access-control-allow-origin'), null);

  r = await call('POST', { item: '  ice  ', name: '' });
  assert.equal(r.status, 201);
  assert.equal(r.data.rows.length, 1);
  const ice = r.data.rows[0];
  assert.equal(r.data.id, ice.id); // the answer says which row is the new one
  assert.equal(ice.item, 'ice');
  assert.equal(ice.name, '');
  assert.match(ice.id, /^[A-Za-z0-9_-]{6,32}$/);
  assert.ok(!Number.isNaN(Date.parse(ice.updatedAt)));

  r = await call('POST', { item: 'sparkling water', name: 'luan', id: 'client-chosen', updatedAt: 'x' });
  assert.equal(r.status, 201);
  assert.notEqual(r.data.rows[1].id, 'client-chosen');

  r = await call('PATCH', { id: ice.id, name: 'vivian' });
  assert.equal(r.status, 200);
  assert.equal(r.data.rows[0].name, 'vivian');
  assert.equal(r.data.rows[0].item, 'ice');
  assert.equal(r.data.rows.length, 2);

  r = await call('POST', { item: 'cups', position: 0 });
  assert.equal(r.data.rows[0].item, 'cups');

  r = await call('DELETE', { id: ice.id });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.rows.map((x) => x.item), ['cups', 'sparkling water']);

  r = await call('GET');
  assert.equal(r.data.rows.length, 2);
  assert.equal(r.data.v, 5);

  // unchanged edit: no new version, no history entry
  r = await call('PATCH', { id: r.data.rows[0].id, item: 'cups' });
  assert.equal(r.status, 200);
  assert.equal(r.data.v, 5);
});

test('validation failures', async () => {
  reset();
  const { data } = await call('POST', { item: 'ok' });
  const id = data.rows[0].id;
  const bad = [
    ['POST', { item: '' }, 400],
    ['POST', { item: '   \n\t ' }, 400],
    ['POST', { name: 'nobody' }, 400],
    ['POST', { item: 'x'.repeat(81) }, 400],
    ['POST', { item: 'x', name: 'n'.repeat(41) }, 400],
    ['POST', { item: 42 }, 400],
    ['POST', { item: ['a'] }, 400],
    ['POST', { item: 'x', name: { a: 1 } }, 400],
    ['POST', [1, 2], 400],
    ['POST', '{not json', 400],
    ['POST', '"just a string"', 400],
    ['PATCH', { id }, 400],
    ['PATCH', { id, item: '' }, 400],
    ['PATCH', { item: 'no id' }, 400],
    ['PATCH', { id: '../../etc', item: 'x' }, 400],
    ['PATCH', { id: 'doesnotexist1', item: 'x' }, 404],
    ['DELETE', { id: 'doesnotexist1' }, 404],
    ['DELETE', {}, 400],
  ];
  for (const [method, body, status] of bad) {
    const r = await call(method, body);
    assert.equal(r.status, status, `${method} ${JSON.stringify(body)}`);
    assert.equal(typeof r.data.error, 'string');
    assert.ok(r.data.error.length < 120);
  }
  // 404s carry the fresh list so the page can re-render
  const gone = await call('DELETE', { id: 'doesnotexist1' });
  assert.equal(gone.data.rows.length, 1);

  // exactly at the limits is fine; emoji count as one character
  let r = await call('POST', { item: '🍰'.repeat(80), name: 'n'.repeat(40) });
  assert.equal(r.status, 201);

  // control characters and invisible direction marks are stripped, whitespace collapsed
  r = await call('POST', { item: 'che\u0000ese\u202E  \n board\u200B', name: '\u0007bo\tb' });
  assert.equal(r.status, 201);
  assert.equal(r.data.rows.at(-1).item, 'cheese board');
  assert.equal(r.data.rows.at(-1).name, 'bo b');

  // markup is stored as plain text (the page inserts it as text)
  r = await call('POST', { item: '<img src=x onerror=alert(1)>' });
  assert.equal(r.data.rows.at(-1).item, '<img src=x onerror=alert(1)>');

  // not JSON / too big / wrong method
  assert.equal((await call('POST', 'item=x', { type: 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await call('POST', 'item=x', { type: 'text/plain' })).status, 415);
  assert.equal((await call('POST', { item: 'x', pad: 'p'.repeat(5000) })).status, 413);
  r = await call('PUT', { item: 'x' });
  assert.equal(r.status, 405);
  assert.equal((await call('GET')).data.rows.length, 4);
});

test('cross-origin and origin-less writes are rejected, reads are not', async () => {
  reset();
  assert.equal((await call('POST', { item: 'x' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', { item: 'x' }, { origin: 'https://cphb.vercel.app.evil.example' })).status, 403);
  assert.equal((await call('POST', { item: 'x' }, { origin: 'null' })).status, 403);
  assert.equal((await call('POST', { item: 'x' }, { origin: null })).status, 403);
  assert.equal((await call('DELETE', { id: 'abcdefgh' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('PATCH', { id: 'abcdefgh', item: 'y' }, { origin: 'https://evil.example' })).status, 403);
  const r = await call('GET', undefined, { origin: 'https://evil.example' });
  assert.equal(r.status, 200);
  assert.equal(r.data.rows.length, 0);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
});

test('list is capped at 150 rows', async () => {
  reset();
  for (let i = 0; i < 150; i++) assert.equal((await call('POST', { item: `thing ${i}` })).status, 201);
  const r = await call('POST', { item: 'one too many' });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'full');
  assert.equal(r.data.rows.length, 150);
  // deleting frees a slot
  await call('DELETE', { id: r.data.rows[0].id });
  assert.equal((await call('POST', { item: 'fits now' })).status, 201);
});

test('per-IP write rate limit', async () => {
  reset();
  const ip = '203.0.113.9';
  for (let i = 0; i < 20; i++) assert.equal((await call('POST', { item: `w${i}` }, { ip })).status, 201, `write ${i}`);
  const r = await call('POST', { item: 'w20' }, { ip });
  assert.equal(r.status, 429);
  assert.equal(r.data.code, 'rate');
  // invalid writes count too; reads and other IPs are unaffected
  assert.equal((await call('POST', { item: '' }, { ip })).status, 429);
  assert.equal((await call('GET', undefined, { ip })).status, 200);
  assert.equal((await call('POST', { item: 'someone else' })).status, 201);
  assert.equal((await call('GET')).data.rows.length, 21);
});

test('concurrent adds: nothing lost', async () => {
  reset();
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => call('POST', { item: `dish ${i}`, name: `guest ${i}` })));
  assert.ok(results.every((r) => r.status === 201), results.map((r) => r.status).join());
  const { data } = await call('GET');
  assert.equal(data.rows.length, 25);
  assert.equal(new Set(data.rows.map((r) => r.item)).size, 25);
  assert.equal(new Set(data.rows.map((r) => r.id)).size, 25);
  assert.equal(data.v, 25);
});

test('concurrent edits of different rows (and different fields of one row): nothing lost', async () => {
  reset();
  for (let i = 0; i < 12; i++) await call('POST', { item: `wish ${i}` });
  const rows = (await call('GET')).data.rows;
  const edits = rows.map((r, i) => call('PATCH', { id: r.id, name: `claimed by ${i}` }));
  edits.push(call('PATCH', { id: rows[0].id, item: 'renamed wish' }));
  edits.push(call('DELETE', { id: rows[11].id }));
  edits.push(call('POST', { item: 'late addition' }));
  const results = await Promise.all(edits);
  assert.ok(results.every((r) => r.status === 200 || r.status === 201 || r.status === 404), results.map((r) => r.status).join());
  const after = (await call('GET')).data.rows;
  for (let i = 0; i < 11; i++) {
    const row = after.find((r) => r.id === rows[i].id);
    assert.equal(row.name, `claimed by ${i}`);
  }
  assert.equal(after.find((r) => r.id === rows[0].id).item, 'renamed wish');
  assert.equal(after.find((r) => r.id === rows[11].id), undefined);
  assert.ok(after.some((r) => r.item === 'late addition'));
});

test('history is appended, capped, and needs the secret', async () => {
  reset();
  const a = (await call('POST', { item: 'ice' })).data.rows[0];
  await call('PATCH', { id: a.id, name: 'vivian' });
  await call('DELETE', { id: a.id });

  let r = await admin('GET', '?history=1');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.history.map((e) => e.op), ['delete', 'update', 'add']); // newest first
  assert.deepEqual(r.data.history.map((e) => e.seq), [3, 2, 1]);
  const [del, upd, add] = r.data.history;
  assert.equal(add.before, null);
  assert.equal(add.after.item, 'ice');
  assert.equal(upd.before.name, '');
  assert.equal(upd.after.name, 'vivian');
  assert.equal(del.before.name, 'vivian');
  assert.equal(del.after, null);
  assert.ok(r.data.history.every((e) => !Number.isNaN(Date.parse(e.at))));

  assert.equal((await admin('GET', '?history=1', undefined, 'wrong-secret-wrong-secret')).status, 401);
  assert.equal((await admin('GET', '?history=1', undefined, null)).status, 401);
  // a guest's browser can't read it either
  assert.equal((await call('GET', undefined, { query: '?history=1' })).status, 401);

  // cap: only the last 500 entries are kept
  for (let i = 0; i < 260; i++) {
    const row = (await call('POST', { item: `t${i}` })).data.rows.at(-1);
    await call('DELETE', { id: row.id });
  }
  r = await admin('GET', '?history=1&limit=500');
  assert.equal(r.data.history.length, 500);
  assert.equal(r.data.history[0].seq, 523);
  assert.equal(r.data.history.at(-1).seq, 24);
  assert.equal((await admin('GET', '?history=1')).data.history.length, 50);
});

test('restore by change number and by time; restore can itself be undone', async () => {
  reset();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await call('POST', { item: 'ice' });
  await call('POST', { item: 'cups', name: 'luan' });
  const good = (await call('POST', { item: 'cake', name: 'vivian' })).data; // v3
  await wait(15);
  const goodTime = new Date().toISOString();
  await wait(15);
  // "vandalism": edit one, delete one, add junk, delete from the middle
  await call('PATCH', { id: good.rows[0].id, item: 'JUNK', name: 'troll' });
  await call('DELETE', { id: good.rows[1].id });
  await call('POST', { item: 'spam spam', position: 0 });
  const messy = (await call('DELETE', { id: good.rows[2].id })).data; // v7
  assert.equal(messy.v, 7);

  // dry run changes nothing
  let r = await admin('POST', '?restore=1', { seq: 3, dryRun: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.rows, good.rows);
  assert.equal((await call('GET')).data.v, 7);

  r = await admin('POST', '?restore=1', { seq: 3 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.rows, good.rows);
  assert.equal(r.data.v, 8);
  assert.deepEqual((await call('GET')).data.rows, good.rows);

  // the restore is in the history and can be reversed
  const h = (await admin('GET', '?history=1')).data.history;
  assert.equal(h[0].op, 'restore');
  assert.deepEqual(h[0].before, messy.rows);
  r = await admin('POST', '?restore=1', { seq: 7 });
  assert.deepEqual(r.data.rows, messy.rows);

  // by time
  r = await admin('POST', '?restore=1', { at: goodTime });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.rows, good.rows);

  // intermediate point, across earlier restores
  r = await admin('POST', '?restore=1', { seq: 5, dryRun: true });
  assert.deepEqual(r.data.rows.map((x) => x.item), ['JUNK', 'cake']);

  // back to the very beginning
  r = await admin('POST', '?restore=1', { at: '2000-01-01T00:00:00Z', dryRun: true });
  assert.deepEqual(r.data.rows, []);

  // guests keep working after a restore
  assert.equal((await call('POST', { item: 'napkins' })).status, 201);
});

test('restore: missing secret, wrong secret, bad input, too old', async () => {
  reset();
  await call('POST', { item: 'ice' });
  assert.equal((await admin('POST', '?restore=1', { seq: 0 }, 'wrong-secret-wrong-secret')).status, 401);
  assert.equal((await admin('POST', '?restore=1', { seq: 0 }, null)).status, 401);
  assert.equal((await admin('POST', '?restore=1', { seq: 0 }, SECRET + 'x')).status, 401);
  // a guest's browser (same origin, no secret) can't restore
  assert.equal((await call('POST', { seq: 0 }, { query: '?restore=1' })).status, 401);
  assert.equal((await call('GET')).data.rows.length, 1);

  assert.equal((await admin('POST', '?restore=1', {})).status, 400);
  assert.equal((await admin('POST', '?restore=1', { seq: 99 })).status, 400);
  assert.equal((await admin('POST', '?restore=1', { seq: -1 })).status, 400);
  assert.equal((await admin('POST', '?restore=1', { at: 'yesterday-ish' })).status, 400);

  // secret not configured on the server -> clear 503, even with a "right" guess
  delete process.env.BRING_ADMIN_SECRET;
  let r = await admin('POST', '?restore=1', { seq: 0 });
  assert.equal(r.status, 503);
  assert.match(r.data.error, /BRING_ADMIN_SECRET/);
  process.env.BRING_ADMIN_SECRET = 'short';
  assert.equal((await admin('POST', '?restore=1', { seq: 0 }, 'short')).status, 503);
  process.env.BRING_ADMIN_SECRET = SECRET;

  // older than the retained history
  for (let i = 0; i < 251; i++) {
    const row = (await call('POST', { item: `t${i}` })).data.rows.at(-1);
    await call('DELETE', { id: row.id });
  }
  r = await admin('POST', '?restore=1', { seq: 1 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'too-old');
  assert.equal((await admin('POST', '?restore=1', { at: '2000-01-01T00:00:00Z' })).status, 409);

  // repeated wrong guesses get rate limited
  const ip = '198.51.100.7';
  let last;
  for (let i = 0; i < 11; i++) last = await call('GET', undefined, { ip, query: '?history=1', origin: null, headers: { authorization: 'Bearer nope' } });
  assert.equal(last.status, 429);
});

test('on Vercel without store env vars: clear 503, no silent fallback', async () => {
  reset();
  await call('POST', { item: 'local only' });
  process.env.VERCEL = '1';
  let r = await call('GET');
  assert.equal(r.status, 503);
  assert.equal(r.data.code, 'not-configured');
  assert.match(r.data.error, /isn't set up/);
  assert.equal(r.data.rows, undefined);
  assert.equal((await call('POST', { item: 'x' })).status, 503);
  delete process.env.VERCEL;
  process.env.NODE_ENV = 'production';
  assert.equal((await call('GET')).status, 503);
  delete process.env.NODE_ENV;
  assert.equal((await call('GET')).status, 200);
});

test('real-store adapter: request shapes against a fake Upstash REST endpoint, and outage -> 503', async () => {
  reset();
  // A FAKE of the Upstash REST API (not the real service): checks the wire
  // format the adapter sends, and that the handlers work through it.
  const kv = new Map();
  const seen = [];
  const run = (cmd) => {
    const [name, ...a] = cmd;
    if (name === 'GET') return kv.get(a[0]) ?? null;
    if (name === 'LRANGE') return kv.get(a[0]) ?? [];
    if (name === 'INCR') { kv.set(a[0], (kv.get(a[0]) || 0) + 1); return kv.get(a[0]); }
    if (name === 'EXPIRE') return 1;
    if (name === 'EVAL') {
      const [script, n, state, ver, hist, expected, next, nextV, entry, cap] = a;
      assert.equal(n, 3);
      assert.match(script, /LTRIM/);
      if ((kv.get(ver) ?? '0') !== expected) return 0;
      kv.set(state, next); kv.set(ver, nextV);
      kv.set(hist, [...(kv.get(hist) || []), entry].slice(-Number(cap)));
      return 1;
    }
    throw new Error('unexpected command ' + name);
  };
  const realFetch = globalThis.fetch;
  let down = false;
  globalThis.fetch = async (url, init) => {
    if (down) throw new TypeError('fetch failed');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer fake-token');
    const body = JSON.parse(init.body);
    seen.push(new URL(url).pathname);
    const out = url.endsWith('/pipeline') ? body.map((c) => ({ result: run(c) })) : { result: run(body) };
    return new Response(JSON.stringify(out), { status: 200 });
  };
  process.env.KV_REST_API_URL = 'https://fake-upstash.example/';
  process.env.KV_REST_API_TOKEN = 'fake-token';
  process.env.VERCEL = '1';
  try {
    let r = await call('GET');
    assert.deepEqual(r.data, { v: 0, rows: [] });
    r = await call('POST', { item: 'ice' });
    assert.equal(r.status, 201);
    r = await call('PATCH', { id: r.data.rows[0].id, name: 'vivian' });
    assert.equal(r.data.rows[0].name, 'vivian');
    assert.equal(kv.get('bring:ver'), '2');
    assert.equal(JSON.parse(kv.get('bring:state')).rows[0].name, 'vivian');
    assert.equal(kv.get('bring:history').length, 2);
    assert.ok(seen.includes('/pipeline'));
    r = await admin('POST', '?restore=1', { seq: 1 });
    assert.equal(r.data.rows[0].name, '');
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => call('POST', { item: `c${i}` })));
    assert.ok(results.every((x) => x.status === 201));
    assert.equal((await call('GET')).data.rows.length, 7);

    down = true;
    r = await call('GET');
    assert.equal(r.status, 503);
    assert.equal(r.data.code, 'store');
    assert.equal((await call('POST', { item: 'x' })).status, 503);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN; delete process.env.VERCEL;
  }
});
