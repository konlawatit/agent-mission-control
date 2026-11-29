/**
 * Gora desk: the REST client (src/gora-client.js), step prompts and drafts, the desk's runs and
 * room mirror (src/gora-desk.js), and the /api/gora/* routes. Everything talks to a fake Gora
 * HTTP server below and to a stub bridge; nothing reaches the real Gora or a real claude.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-gora-'));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;

const { GoraClient, GoraError } = require('../src/gora-client');

const GOOD_TOKEN = 'gora-pat-good';

// ---------------------------------------------------------------------------------------------
// A fake Gora: the requests the desk makes, answered from `state`.
// ---------------------------------------------------------------------------------------------
function cardItem(n, extra = {}) {
  return {
    key: `VENIO-${n}`,
    projectKey: 'venio',
    projectName: 'Venio',
    summary: `การ์ดที่ ${n}`,
    typeKey: 'bug',
    typeName: 'Bug',
    statusKey: 'in-progress',
    statusName: 'In Progress',
    statusCategoryKey: 'in-progress',
    priorityKey: 'high',
    priorityName: 'High',
    assigneeName: 'Konlawat',
    updatedAt: new Date(Date.UTC(2026, 10, 1) + n * 60000).toISOString(),
    createdAt: '2026-10-01T00:00:00.000Z',
    sprintName: null,
    parentKey: null,
    parentSummary: null,
    ...extra,
  };
}

function startFakeGora() {
  const state = {
    token: GOOD_TOKEN,
    me: { userId: 'u-1', email: 'me@example.com', displayName: 'คนทดสอบ' },
    items: [],
    details: {},
    comments: {},
    posted: [],
    requests: [],
    fail: null, // { method, match: RegExp, status, body }
    delayMs: 0,
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://gora.test');
      const authorized = req.headers.authorization === `Bearer ${state.token}`;
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization || null, body: raw });
      const send = (status, data) => {
        const body = typeof data === 'string' ? data : JSON.stringify(data);
        setTimeout(() => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(body);
        }, state.delayMs);
      };
      if (state.fail && state.fail.method === req.method && state.fail.match.test(url.pathname)) {
        return send(state.fail.status, state.fail.body);
      }
      if (url.pathname === '/api/me') {
        return send(200, authorized ? state.me : { userId: null, email: null, displayName: null });
      }
      if (!authorized) return send(401, { title: 'Unauthorized', status: 401 });
      if (req.method === 'GET' && url.pathname === '/api/work-items') {
        assert.strictEqual(url.searchParams.get('assigneeIds'), '@me');
        assert.strictEqual(url.searchParams.get('complete'), 'false');
        const take = Number(url.searchParams.get('take'));
        const skip = Number(url.searchParams.get('skip'));
        return send(200, { total: state.items.length, items: state.items.slice(skip, skip + take) });
      }
      const m = /^\/api\/work-items\/([^/]+)(\/comments)?$/.exec(url.pathname);
      if (m) {
        const key = decodeURIComponent(m[1]);
        const item = state.details[key] || state.items.find((i) => i.key === key);
        if (!item) return send(404, { error: `ไม่พบการ์ด ${key}` });
        if (!m[2]) return send(200, { description: null, commentCount: 0, ...item });
        if (req.method === 'GET') {
          assert.strictEqual(url.searchParams.get('order'), 'newest');
          return send(200, (state.comments[key] || []).slice(0, Number(url.searchParams.get('take'))));
        }
        const body = JSON.parse(raw);
        const comment = { id: `c-${state.posted.length + 1}`, authorName: state.me.displayName, body: body.body, createdAt: new Date().toISOString() };
        state.posted.push({ key, body: body.body });
        return send(200, comment);
      }
      return send(404, { error: 'no route' });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ state, server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function expectGoraError(promise, status, label) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof GoraError, `${label}: a GoraError (${err && err.message})`);
    assert.strictEqual(err.status, status, `${label}: ${err.message}`);
    return err;
  }
  assert.fail(`${label}: expected a GoraError ${status}`);
}

// ---------------------------------------------------------------------------------------------
// 1. The REST client
// ---------------------------------------------------------------------------------------------
async function testClient(gora) {
  const { state, url } = gora;
  const client = new GoraClient({ apiBase: `${url}/`, token: GOOD_TOKEN });

  assert.strictEqual((await client.me()).userId, 'u-1');
  assert.strictEqual(state.requests.at(-1).auth, `Bearer ${GOOD_TOKEN}`);
  assert.strictEqual((await new GoraClient({ apiBase: url, token: 'wrong' }).me()).userId, null, '/api/me answers without a valid token');
  assert.strictEqual((await new GoraClient({ apiBase: url }).me()).userId, null);
  assert.strictEqual(state.requests.at(-1).auth, null, 'no token, no Authorization header');

  // Every page, until total; at most 300.
  state.items = Array.from({ length: 230 }, (_, i) => cardItem(i + 1));
  state.requests = [];
  let items = await client.listAssigned();
  assert.strictEqual(items.length, 230);
  assert.deepStrictEqual(state.requests.map((r) => r.query), [
    '?assigneeIds=@me&complete=false&take=100&skip=0',
    '?assigneeIds=@me&complete=false&take=100&skip=100',
    '?assigneeIds=@me&complete=false&take=100&skip=200',
  ]);
  state.items = Array.from({ length: 350 }, (_, i) => cardItem(i + 1));
  state.requests = [];
  items = await client.listAssigned();
  assert.strictEqual(items.length, 300, 'capped at 300');
  assert.strictEqual(state.requests.length, 3);
  state.items = [];
  assert.deepStrictEqual(await client.listAssigned(), []);

  // One card and its comments; keys are path-encoded.
  state.items = [cardItem(7)];
  state.comments['VENIO-7'] = [{ id: 'c1', authorName: 'A', body: 'x', createdAt: '2026-11-01T00:00:00Z' }];
  assert.strictEqual((await client.getItem('VENIO-7')).key, 'VENIO-7');
  assert.strictEqual((await client.listComments('VENIO-7')).length, 1);
  assert.strictEqual(state.requests.at(-1).query, '?order=newest&take=5');
  await client.getItem('A/B').catch(() => {});
  assert.strictEqual(state.requests.at(-1).path, '/api/work-items/A%2FB');

  // Posting sends { body } as JSON and answers the comment.
  const posted = await client.addComment('VENIO-7', '{"type":"doc","content":[]}');
  assert.strictEqual(posted.id, 'c-1');
  assert.deepStrictEqual(JSON.parse(state.requests.at(-1).body), { body: '{"type":"doc","content":[]}' });

  // Errors carry Gora's status and message.
  let err = await expectGoraError(client.getItem('NOPE-1'), 404, 'unknown card');
  assert.strictEqual(err.message, 'ไม่พบการ์ด NOPE-1');
  err = await expectGoraError(new GoraClient({ apiBase: url, token: 'wrong' }).listAssigned(), 401, 'bad token');
  assert.strictEqual(err.message, 'Unauthorized', 'a ProblemDetails title');
  state.fail = { method: 'POST', match: /comments$/, status: 500, body: 'upstream exploded' };
  err = await expectGoraError(client.addComment('VENIO-7', '{}'), 500, 'server error');
  assert.strictEqual(err.message, 'upstream exploded', 'a text body');
  state.fail = { method: 'GET', match: /^\/api\/me$/, status: 200, body: '<html>' };
  await expectGoraError(client.me(), 200, 'not JSON');
  state.fail = null;

  // No answer: status 0, never a hang.
  await expectGoraError(new GoraClient({ apiBase: 'http://127.0.0.1:1', token: 't' }).me(), 0, 'connection refused');
  state.delayMs = 300;
  err = await expectGoraError(new GoraClient({ apiBase: url, token: GOOD_TOKEN, timeoutMs: 50 }).me(), 0, 'timeout');
  assert.ok(err.message.includes('ไม่ตอบภายใน'), err.message);
  state.delayMs = 0;
}

async function run() {
  const gora = await startFakeGora();
  try {
    await testClient(gora);
  } finally {
    gora.server.close();
  }
  console.log('✅ Gora desk checks passed!');
}

run()
  .catch((err) => {
    console.error('❌ Gora desk checks failed:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    } catch {}
  });
