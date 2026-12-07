// "what people are bringing" list: one Vercel Function, no dependencies.
// Docs: ../BRING-LIST.md
//
//   GET    /api/bring                 -> { v, rows }
//   POST   /api/bring  {item, name?, position?}   add a row (answer also has its new id)
//   PATCH  /api/bring  {id, item?, name?}         change a row
//   DELETE /api/bring  {id}                       remove a row
//   GET    /api/bring?history=1       (admin secret) list recent changes
//   POST   /api/bring?restore=1       (admin secret) put the list back
//
// Every write is per row and returns the fresh full list.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const LIMITS = {
  item: 80, // characters
  name: 40,
  rows: 150,
  history: 500, // entries kept
  bodyBytes: 2048,
  writesPerMinute: 20, // per IP
  adminPerMinute: 10, // per IP
  retries: 8, // when two people write at the same moment
};

const KEYS = { state: 'bring:state', ver: 'bring:ver', hist: 'bring:history' };
const ADMIN_ENV = 'BRING_ADMIN_SECRET';

// ---------------------------------------------------------------- storage

class StoreError extends Error {}

// Compare-and-swap: only writes if nobody else wrote since we read.
// KEYS: state, ver, hist. ARGV: expected version, new state JSON,
// new version, history entry JSON, history cap.
const COMMIT_SCRIPT = `
local cur = redis.call('GET', KEYS[2])
if not cur then cur = '0' end
if cur ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[3])
redis.call('RPUSH', KEYS[3], ARGV[4])
redis.call('LTRIM', KEYS[3], -tonumber(ARGV[5]), -1)
return 1
`;

// Upstash Redis over its REST API (plain fetch, so no npm package needed).
function upstashStore(baseUrl, token) {
  const base = baseUrl.replace(/\/+$/, '');
  async function call(path, body) {
    let res, data;
    try {
      res = await fetch(base + path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      data = await res.json();
    } catch (err) {
      throw new StoreError(`store unreachable: ${err && err.message}`);
    }
    if (!res.ok || (data && data.error)) {
      throw new StoreError(`store error ${res.status}: ${data && data.error}`);
    }
    return data;
  }
  return {
    kind: 'upstash',
    async read() {
      const { result } = await call('', ['GET', KEYS.state]);
      return result ? JSON.parse(result) : { v: 0, rows: [] };
    },
    async commit(expectedV, next, entry, cap) {
      const { result } = await call('', [
        'EVAL', COMMIT_SCRIPT, 3, KEYS.state, KEYS.ver, KEYS.hist,
        String(expectedV), JSON.stringify(next), String(next.v), JSON.stringify(entry), String(cap),
      ]);
      return result === 1;
    },
    async history() {
      const { result } = await call('', ['LRANGE', KEYS.hist, 0, -1]);
      return (result || []).map((s) => JSON.parse(s));
    },
    async hit(key, ttlSeconds) {
      const out = await call('/pipeline', [['INCR', key], ['EXPIRE', key, ttlSeconds]]);
      if (!Array.isArray(out) || out[0].error) throw new StoreError('store error: rate counter');
      return out[0].result;
    },
  };
}

// In-memory stand-in for local runs and tests. Same contract as above.
function memoryStore() {
  let state = JSON.stringify({ v: 0, rows: [] });
  let hist = [];
  const counters = new Map();
  const tick = () => new Promise((r) => setImmediate(r)); // let requests interleave like a real network
  return {
    kind: 'memory',
    async read() { await tick(); return JSON.parse(state); },
    async commit(expectedV, next, entry, cap) {
      await tick();
      if (JSON.parse(state).v !== expectedV) return false;
      state = JSON.stringify(next);
      hist.push(JSON.stringify(entry));
      if (hist.length > cap) hist = hist.slice(-cap);
      return true;
    },
    async history() { await tick(); return hist.map((s) => JSON.parse(s)); },
    async hit(key, ttlSeconds) {
      const now = Date.now();
      const c = counters.get(key);
      if (!c || c.until <= now) { counters.set(key, { n: 1, until: now + ttlSeconds * 1000 }); return 1; }
      c.n += 1;
      return c.n;
    },
  };
}

let upstash = null;
function getStore() {
  const env = process.env;
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    if (!upstash || upstash.url !== url || upstash.token !== token) upstash = { url, token, store: upstashStore(url, token) };
    return upstash.store;
  }
  // On Vercel (or any production run) never fall back silently.
  if (env.VERCEL || env.VERCEL_ENV || env.NODE_ENV === 'production') return null;
  if (!globalThis.__bringLocalStore) globalThis.__bringLocalStore = memoryStore();
  return globalThis.__bringLocalStore;
}

// ---------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}

function json(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

// Trim, drop control / invisible direction characters, collapse whitespace.
function cleanText(value, field, max, required) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new HttpError(400, 'invalid', `${field} must be text`);
  if (value.length > max * 8) throw new HttpError(400, 'invalid', `${field} is too long (max ${max} characters)`);
  const text = value
    .normalize('NFC')
    .replace(/[\t\n\r\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\p{Cs}\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const length = [...text].length;
  if (required && length === 0) throw new HttpError(400, 'invalid', `${field} can't be empty`);
  if (length > max) throw new HttpError(400, 'invalid', `${field} is too long (max ${max} characters)`);
  return text;
}

function cleanId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{6,32}$/.test(value)) {
    throw new HttpError(400, 'invalid', 'missing or malformed id');
  }
  return value;
}

function clientKey(request) {
  const h = request.headers;
  const ip = (h.get('x-real-ip') || (h.get('x-forwarded-for') || '').split(',')[0] || 'unknown').trim();
  // hashed so raw IP addresses are not kept in the store
  return createHash('sha256').update(ip).digest('hex').slice(0, 20);
}

async function rateLimit(store, request, bucket, max) {
  const minute = Math.floor(Date.now() / 60000);
  const n = await store.hit(`bring:rl:${bucket}:${clientKey(request)}:${minute}`, 90);
  if (n > max) throw new HttpError(429, 'rate', 'slow down a little, then try again in a minute');
}

function sameOrigin(request, url) {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  const ours = [url.host, request.headers.get('host'), request.headers.get('x-forwarded-host')];
  return ours.some((h) => h && h.toLowerCase() === host.toLowerCase());
}

async function readJson(request) {
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'invalid', 'send JSON (content-type: application/json)');
  if (Number(request.headers.get('content-length')) > LIMITS.bodyBytes) throw new HttpError(413, 'invalid', 'that is too much text');
  const raw = await request.text();
  if (Buffer.byteLength(raw) > LIMITS.bodyBytes) throw new HttpError(413, 'invalid', 'that is too much text');
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid', "couldn't read that (not valid JSON)"); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid', 'expected a JSON object');
  return body;
}

const newId = () => randomBytes(9).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Read, change, write-if-unchanged; retry when someone else got in first.
// `change(state, store)` returns { rows, entry } or { noop: true }, or throws HttpError.
async function mutate(store, change) {
  for (let attempt = 0; attempt < LIMITS.retries; attempt++) {
    const state = await store.read();
    const result = await change(state);
    if (result.noop) return { ...state, entry: null };
    const next = { v: state.v + 1, rows: result.rows };
    const entry = { seq: next.v, at: new Date().toISOString(), ...result.entry };
    if (await store.commit(state.v, next, entry, LIMITS.history)) return { ...next, entry };
    await sleep(5 + Math.random() * 20 * (attempt + 1));
  }
  throw new HttpError(503, 'busy', 'the list is busy, try again');
}

// ---------------------------------------------------------------- guest operations

function addRow(body) {
  const item = cleanText(body.item, 'item', LIMITS.item, true);
  const name = cleanText(body.name, 'name', LIMITS.name, false);
  const wanted = Number.isInteger(body.position) ? body.position : null;
  return (state) => {
    if (state.rows.length >= LIMITS.rows) throw new HttpError(409, 'full', 'the list is full', { rows: state.rows, v: state.v });
    const row = { id: newId(), item, name, updatedAt: new Date().toISOString() };
    const index = wanted === null ? state.rows.length : Math.max(0, Math.min(wanted, state.rows.length));
    const rows = state.rows.slice();
    rows.splice(index, 0, row);
    return { rows, entry: { op: 'add', before: null, after: row, index } };
  };
}

function updateRow(body) {
  const id = cleanId(body.id);
  const patch = {};
  if ('item' in body) patch.item = cleanText(body.item, 'item', LIMITS.item, true);
  if ('name' in body) patch.name = cleanText(body.name, 'name', LIMITS.name, false);
  if (!('item' in patch) && !('name' in patch)) throw new HttpError(400, 'invalid', 'nothing to change');
  return (state) => {
    const index = state.rows.findIndex((r) => r.id === id);
    if (index < 0) throw new HttpError(404, 'gone', 'that row is not on the list any more', { rows: state.rows, v: state.v });
    const before = state.rows[index];
    const after = { ...before, ...patch };
    if (after.item === before.item && after.name === before.name) return { noop: true };
    after.updatedAt = new Date().toISOString();
    const rows = state.rows.slice();
    rows[index] = after;
    return { rows, entry: { op: 'update', before, after, index } };
  };
}

function deleteRow(body) {
  const id = cleanId(body.id);
  return (state) => {
    const index = state.rows.findIndex((r) => r.id === id);
    if (index < 0) throw new HttpError(404, 'gone', 'that row is not on the list any more', { rows: state.rows, v: state.v });
    const rows = state.rows.slice();
    const [before] = rows.splice(index, 1);
    return { rows, entry: { op: 'delete', before, after: null, index } };
  };
}

// ---------------------------------------------------------------- history / restore (admin)

function requireAdmin(request) {
  const secret = process.env[ADMIN_ENV];
  if (!secret || secret.length < 16) {
    throw new HttpError(503, 'not-configured', `restore is not set up (${ADMIN_ENV} is missing or shorter than 16 characters)`);
  }
  const given = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  if (!given || !timingSafeEqual(a, b)) throw new HttpError(401, 'unauthorized', 'wrong or missing admin secret');
}

// Undo one history entry on a list of rows.
function undo(rows, entry) {
  rows = rows.slice();
  if (entry.op === 'restore') return entry.before.slice();
  if (entry.op === 'add') return rows.filter((r) => r.id !== entry.after.id);
  if (entry.op === 'update') {
    const i = rows.findIndex((r) => r.id === entry.before.id);
    if (i >= 0) rows[i] = entry.before;
    return rows;
  }
  if (entry.op === 'delete') {
    rows.splice(Math.max(0, Math.min(entry.index ?? rows.length, rows.length)), 0, entry.before);
    return rows;
  }
  return rows;
}

// The list as it was right after change number `seq` (seq 0 = empty start).
function rowsAt(state, history, target) {
  const bySeq = new Map(history.filter((e) => e.seq <= state.v).map((e) => [e.seq, e]));
  let rows = state.rows;
  for (let seq = state.v; seq > target; seq--) {
    const entry = bySeq.get(seq);
    if (!entry) throw new HttpError(409, 'too-old', `history no longer reaches back to change ${target}`);
    rows = undo(rows, entry);
  }
  return rows;
}

function targetSeq(body, state, history) {
  if (Number.isInteger(body.seq)) {
    if (body.seq < 0 || body.seq > state.v) throw new HttpError(400, 'invalid', `seq must be between 0 and ${state.v}`);
    return body.seq;
  }
  if (typeof body.at === 'string' && !Number.isNaN(Date.parse(body.at))) {
    const when = Date.parse(body.at);
    const known = history.filter((e) => e.seq <= state.v);
    const earlier = known.filter((e) => Date.parse(e.at) <= when);
    if (earlier.length) return Math.max(...earlier.map((e) => e.seq));
    const oldest = known.length ? Math.min(...known.map((e) => e.seq)) : state.v + 1;
    if (oldest === 1 || state.v === 0) return 0; // before the very first change: empty list
    throw new HttpError(409, 'too-old', 'history no longer reaches back that far');
  }
  throw new HttpError(400, 'invalid', 'give "seq" (a change number from the history) or "at" (an ISO time)');
}

async function adminHistory(store, url) {
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, LIMITS.history));
  const [state, history] = [await store.read(), await store.history()];
  return json(200, { v: state.v, rows: state.rows, history: history.reverse().slice(0, limit) });
}

async function adminRestore(store, request) {
  const body = await readJson(request);
  let preview = null;
  const next = await mutate(store, async (state) => {
    const history = await store.history();
    const target = targetSeq(body, state, history);
    const rows = rowsAt(state, history, target);
    if (body.dryRun) { preview = { v: state.v, wouldRestoreTo: target, rows }; return { noop: true }; }
    if (target === state.v) return { noop: true };
    return { rows, entry: { op: 'restore', before: state.rows, after: rows, to: target } };
  });
  if (preview) return json(200, { dryRun: true, ...preview });
  return json(200, { v: next.v, rows: next.rows });
}

// ---------------------------------------------------------------- entry point

async function route(request) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const store = getStore();
  if (!store) {
    throw new HttpError(503, 'not-configured', "the list isn't set up yet (no storage is connected to this site)");
  }

  const isHistory = url.searchParams.has('history');
  const isRestore = url.searchParams.has('restore');
  if ((method === 'GET' && isHistory) || (method === 'POST' && isRestore)) {
    await rateLimit(store, request, 'admin', LIMITS.adminPerMinute);
    requireAdmin(request);
    return isHistory ? adminHistory(store, url) : adminRestore(store, request);
  }

  if (method === 'GET' || method === 'HEAD') {
    const state = await store.read();
    return json(200, { v: state.v, rows: state.rows });
  }

  if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
    if (!sameOrigin(request, url)) throw new HttpError(403, 'forbidden', 'changes are only accepted from the invite page itself');
    await rateLimit(store, request, 'w', LIMITS.writesPerMinute);
    const body = await readJson(request);
    const change = method === 'POST' ? addRow(body) : method === 'PATCH' ? updateRow(body) : deleteRow(body);
    const next = await mutate(store, change);
    const out = { v: next.v, rows: next.rows };
    if (method === 'POST') out.id = next.entry.after.id; // so the page can find the row it just added
    return json(method === 'POST' ? 201 : 200, out);
  }

  return json(405, { error: 'method not allowed', code: 'method' }, { Allow: 'GET, POST, PATCH, DELETE' });
}

async function handle(request) {
  try {
    return await route(request);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message, code: err.code, ...err.extra });
    if (err instanceof StoreError) {
      console.error('[bring]', err.message);
      return json(503, { error: "can't reach the list storage right now", code: 'store' });
    }
    console.error('[bring]', err);
    return json(500, { error: 'something went wrong', code: 'server' });
  }
}

export default { fetch: handle };
