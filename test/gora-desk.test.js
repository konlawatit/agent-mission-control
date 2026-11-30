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

const { EventEmitter } = require('events');
const { GoraClient, GoraError } = require('../src/gora-client');
const { GoraDesk, DeskError, STEP_KINDS, FOOTER, buildStepPrompt, buildDraft, buildCardContext, cardContextPath } = require('../src/gora-desk');

const GOOD_TOKEN = 'gora-pat-good';
const settle = () => new Promise((r) => setImmediate(r));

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
    doneItems: [], // my cards finished in a running sprint
    boards: {}, // projectKey -> what GET /api/boards answers
    details: {},
    comments: {},
    posted: [],
    requests: [],
    fail: null, // { method, match: RegExp (path), query?: RegExp, status, body }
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
      const fail = state.fail;
      if (fail && fail.method === req.method && fail.match.test(url.pathname) && (!fail.query || fail.query.test(url.search))) {
        return send(fail.status, fail.body);
      }
      if (url.pathname === '/api/me') {
        return send(200, authorized ? state.me : { userId: null, email: null, displayName: null });
      }
      if (!authorized) return send(401, { title: 'Unauthorized', status: 401 });
      if (req.method === 'GET' && url.pathname === '/api/work-items') {
        assert.strictEqual(url.searchParams.get('assigneeIds'), '@me');
        assert.strictEqual(url.searchParams.get('orderBy'), 'rank');
        const done = url.searchParams.get('complete') === 'true';
        if (done) assert.strictEqual(url.searchParams.get('sprintKey'), '(active)');
        else assert.strictEqual(url.searchParams.get('complete'), 'false');
        const list = done ? state.doneItems : state.items;
        const take = Number(url.searchParams.get('take'));
        const skip = Number(url.searchParams.get('skip'));
        return send(200, { total: list.length, items: list.slice(skip, skip + take) });
      }
      if (req.method === 'GET' && url.pathname === '/api/boards') {
        return send(200, state.boards[url.searchParams.get('projectKey')] || []);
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
    '?assigneeIds=@me&complete=false&orderBy=rank&take=100&skip=0',
    '?assigneeIds=@me&complete=false&orderBy=rank&take=100&skip=100',
    '?assigneeIds=@me&complete=false&orderBy=rank&take=100&skip=200',
  ]);
  state.items = Array.from({ length: 350 }, (_, i) => cardItem(i + 1));
  state.requests = [];
  items = await client.listAssigned();
  assert.strictEqual(items.length, 300, 'capped at 300');
  assert.strictEqual(state.requests.length, 3);
  state.items = [];
  assert.deepStrictEqual(await client.listAssigned(), []);

  // The cards I finished in a running sprint, and a project's boards.
  state.doneItems = [cardItem(40, { statusKey: 'done' })];
  state.requests = [];
  assert.deepStrictEqual((await client.listDoneInRunningSprints()).map((i) => i.key), ['VENIO-40']);
  assert.strictEqual(state.requests.at(-1).query, '?assigneeIds=@me&complete=true&sprintKey=(active)&orderBy=rank&take=100&skip=0');
  state.doneItems = [];
  state.boards.venio = [{ key: 'b', columns: [] }];
  assert.deepStrictEqual(await client.listBoards('venio'), [{ key: 'b', columns: [] }]);
  assert.strictEqual(state.requests.at(-1).query, '?projectKey=venio');
  assert.deepStrictEqual(await client.listBoards('nothing'), []);
  state.boards = {};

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

// ---------------------------------------------------------------------------------------------
// 2. Step prompts and drafts
// ---------------------------------------------------------------------------------------------
const promptCard = {
  key: 'VENIO-35203',
  summary: 'หน้า login ค้าง',
  typeName: 'Bug',
  statusName: 'In Progress',
  priorityName: 'High',
  description: '## ขั้นตอน\n\n- เปิดหน้า login\n- กด submit สองครั้ง',
};
const promptComments = [
  { authorName: 'สมชาย', createdAt: '2026-11-29T08:00:00Z', text: 'ยังเจออยู่\nบน Chrome' },
  { authorName: 'สมหญิง', createdAt: '2026-11-28T08:00:00Z', text: 'แนบ log แล้ว' },
];

const contextFile = 'C:\\Users\\me\\.agent-mission-control\\gora-cards\\VENIO-35203.md';

function testPromptAndDraft() {
  for (const kind of Object.keys(STEP_KINDS)) {
    const prompt = buildStepPrompt({ kind, note: 'ดูไฟล์ auth.js', card: promptCard, contextFile, webBase: 'https://gora.go5.li' });
    assert.ok(!/[\r\n]/.test(prompt), `${kind}: one line (console input submits on a newline)`);
    assert.ok(!prompt.includes('เปิดหน้า login'), `${kind}: the description stays in the file, not the typed prompt`);
    for (const part of [
      'VENIO-35203',
      'หน้า login ค้าง',
      'ประเภท: Bug',
      'สถานะ: In Progress',
      'ความสำคัญ: High',
      'ลิงก์: https://gora.go5.li/work-items/VENIO-35203',
      `อยู่ในไฟล์ ${contextFile} อ่านไฟล์นี้ก่อนเริ่ม`,
      'Gora เป็นแบบอ่านอย่างเดียว',
      'ห้ามคอมเมนต์',
      'ห้ามเปลี่ยนสถานะ',
      'ห้ามเริ่ม agent session',
      '"## สรุปสำหรับการ์ด"',
      'ดูไฟล์ auth.js',
      STEP_KINDS[kind].label,
    ]) {
      assert.ok(prompt.includes(part), `${kind} prompt carries "${part}"`);
    }
  }
  const investigate = buildStepPrompt({ kind: 'investigate', card: promptCard, contextFile });
  assert.ok(investigate.includes('root cause') && investigate.includes('ห้ามแก้โค้ด'));
  assert.ok(!investigate.includes('ข้อความเพิ่มเติมจากผู้ใช้'), 'no note, no note part');
  assert.ok(buildStepPrompt({ kind: 'fix', card: promptCard, contextFile }).includes('ห้าม push'));
  const ask = buildStepPrompt({ kind: 'ask', note: 'เขียนเทสให้ฟังก์ชัน login', card: promptCard, contextFile });
  assert.ok(ask.includes('คำสั่งจากผู้ใช้: เขียนเทสให้ฟังก์ชัน login'), 'ask: the note is the instruction');
  assert.ok(!ask.includes('ข้อความเพิ่มเติมจากผู้ใช้'));

  // The card file: line breaks kept, comments newest first with author and day.
  const context = buildCardContext({ card: promptCard, comments: promptComments, webBase: 'https://gora.go5.li' });
  for (const part of [
    '# VENIO-35203 · หน้า login ค้าง',
    '- ประเภท: Bug',
    '- ลิงก์: https://gora.go5.li/work-items/VENIO-35203',
    '## ขั้นตอน\n\n- เปิดหน้า login\n- กด submit สองครั้ง',
    '### [1] สมชาย · 2026-11-29\n\nยังเจออยู่\nบน Chrome',
    '### [2] สมหญิง · 2026-11-28\n\nแนบ log แล้ว',
  ]) {
    assert.ok(context.includes(part), `the card file carries ${JSON.stringify(part)}`);
  }
  const bare = buildCardContext({ card: { ...promptCard, description: '' }, comments: [] });
  assert.ok(bare.includes('## รายละเอียด\n\n(ไม่มี)') && bare.includes('## คอมเมนต์ล่าสุด\n\n(ยังไม่มี)'));

  // In the file: description cut at 20000 characters, each comment at 4000, at most five comments.
  const longCard = { ...promptCard, description: 'ด'.repeat(25000) };
  const longComments = Array.from({ length: 7 }, (_, i) => ({ authorName: `คนที่${i + 1}`, text: 'ค'.repeat(5000) }));
  const longContext = buildCardContext({ card: longCard, comments: longComments });
  assert.ok(longContext.includes(`${'ด'.repeat(19999)}…`) && !longContext.includes('ด'.repeat(20000)), 'description cut at 20000');
  assert.ok(longContext.includes(`${'ค'.repeat(3999)}…`) && !longContext.includes('ค'.repeat(4000)), 'comment cut at 4000');
  assert.ok(longContext.includes('คนที่5') && !longContext.includes('คนที่6'), 'five comments');
  // ...while the typed prompt stays short however long the card is.
  const longPrompt = buildStepPrompt({ kind: 'plan', note: 'ดูไฟล์ auth.js', card: longCard, contextFile });
  assert.ok(longPrompt.length < 1500, `the typed prompt stays short (${longPrompt.length} characters)`);
  assert.strictEqual(path.basename(cardContextPath('C:\\data', 'venio-35203')), 'VENIO-35203.md');
  assert.throws(() => cardContextPath('C:\\data', '..\\evil-1'), /รหัสการ์ด/);

  // The draft: the summary section (heading dropped), else the whole answer; with the footer.
  assert.strictEqual(
    buildDraft('ไล่ดูแล้ว\n\n## สรุปสำหรับการ์ด\n\nสาเหตุ: cache ใน `auth.js`\n- ล้าง cache'),
    `สาเหตุ: cache ใน \`auth.js\`\n- ล้าง cache\n\n${FOOTER}`
  );
  assert.strictEqual(
    buildDraft('จะเขียน ## สรุปสำหรับการ์ด ท้ายคำตอบ\n### สรุปสำหรับการ์ด:\nอันแรก\n\n**## สรุปสำหรับการ์ด**\nอันหลัง'),
    `อันหลัง\n\n${FOOTER}`,
    'the last heading wins, in any heading form'
  );
  assert.strictEqual(buildDraft('ตอบสั้น ๆ ไม่มีหัวข้อ\r\nบรรทัดสอง'), `ตอบสั้น ๆ ไม่มีหัวข้อ\nบรรทัดสอง\n\n${FOOTER}`);
  assert.strictEqual(buildDraft('ก่อน\n## สรุปสำหรับการ์ด\n   '), `ก่อน\n## สรุปสำหรับการ์ด\n\n${FOOTER}`, 'an empty section: the whole answer');
  assert.strictEqual(FOOTER, '— สรุปโดย Claude ผ่าน Agent Mission Control');
  assert.strictEqual(buildDraft(''), '');
  assert.strictEqual(buildDraft(null), '');
}

// ---------------------------------------------------------------------------------------------
// 3. The desk with a fake store, bridge and the fake Gora
// ---------------------------------------------------------------------------------------------
class FakeStore extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
    this.sessions = new Map();
  }

  addRoom(id, extra = {}) {
    const room = { id, room: id, cwd: isolatedHome, lifecycle: 'live', status: 'idle', pid: 4242, ...extra };
    this.sessions.set(id, room);
    return room;
  }

  updateSession(id, patch) {
    const room = this.sessions.get(id);
    if (!room) return null;
    Object.assign(room, patch);
    this.emit('change', { type: 'session_updated', detail: { sessionId: id } });
    return room;
  }

  hook(id, hookEvent, extra = {}) {
    const room = this.sessions.get(id);
    if (room && hookEvent === 'Stop') room.status = 'done';
    if (room && hookEvent === 'SessionEnd') Object.assign(room, { lifecycle: 'history', status: 'closed' });
    this.emit('change', { type: 'hook_event', detail: { sessionId: id, hookEvent, ...extra } });
  }

  stop(id, lastAssistantMessage) {
    this.hook(id, 'Stop', lastAssistantMessage === undefined ? {} : { lastAssistantMessage });
  }

  archive(id) {
    Object.assign(this.sessions.get(id), { lifecycle: 'history', status: 'closed' });
    this.emit('change', { type: 'session_archived', detail: { sessionId: id } });
  }

  remove(id) {
    this.sessions.delete(id);
    this.emit('change', { type: 'session_removed', detail: { sessionId: id } });
  }

  merge(id, into) {
    this.sessions.delete(id);
    this.emit('change', { type: 'session_merged', detail: { sessionId: id, into } });
  }
}

function fakeBridge() {
  return {
    calls: [],
    reply: { ok: true, delivered: true, message: 'ส่งแล้ว' },
    async dispatchCommand(sessionId, text, opts = {}) {
      this.calls.push({ sessionId, text, opts });
      if (this.reply instanceof Error) throw this.reply;
      return this.reply;
    },
  };
}

function setupDesk(gora, { dataDir, store } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(isolatedHome, 'desk-'));
  const fakeStore = store || new FakeStore(dir);
  const bridge = fakeBridge();
  const usageGuard = {
    holding: false,
    isHolding() {
      return this.holding;
    },
  };
  const transcripts = new Map();
  const opened = [];
  const make = () =>
    new GoraDesk(fakeStore, bridge, {
      dataDir: dir,
      usageGuard,
      apiBase: gora.url,
      webBase: 'https://gora.go5.li',
      saveDebounceMs: 5,
      readTranscriptText: (room) => transcripts.get(room && room.id) || null,
      openRoom: async ({ cwd, room, goal }) => {
        const id = `room-opened-${opened.length + 1}`;
        opened.push({ id, cwd, room, goal });
        fakeStore.addRoom(id, { cwd, pid: null, paneId: '7' });
        return { sessionId: id, launchResult: { ok: true, message: 'เปิดแท็บแล้ว' } };
      },
    });
  return { dataDir: dir, store: fakeStore, bridge, usageGuard, transcripts, opened, desk: make(), make };
}

async function expectDeskError(promiseOrFn, status, label) {
  try {
    const r = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    if (r && typeof r.then === 'function') await r;
  } catch (err) {
    assert.ok(err instanceof DeskError, `${label}: a DeskError (${err && err.message})`);
    assert.strictEqual(err.statusCode, status, `${label}: ${err.message}`);
    assert.ok(/[฀-๿]/.test(err.message), `${label}: a Thai message (${err.message})`);
    return err;
  }
  assert.fail(`${label}: expected ${status}`);
}

const pmDoc = (...paras) => JSON.stringify({ type: 'doc', content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });

const VENIO_BOARDS = [
  { key: 'other', name: 'บอร์ดรอง', position: 10, columns: [{ name: 'All', position: 0, statusKeys: ['in-progress'] }] },
  {
    key: 'main',
    name: 'Venio board',
    position: 0,
    runningSprints: [{ key: 's7', name: 'Sprint 7' }, null],
    columns: [
      { name: 'Done', position: 20, statusKeys: ['done'] },
      { name: 'To Do', position: 0, statusKeys: ['to_do', 'new'] },
      { name: 'In Progress', position: 10, statusKeys: ['in-progress'] },
      { name: '  ', position: 30, statusKeys: ['x'] },
    ],
  },
];

function seedCards(state) {
  state.items = [cardItem(1), cardItem(3), cardItem(2)];
  state.doneItems = [cardItem(5, { statusKey: 'done', statusName: 'Done', statusCategoryKey: 'done' }), cardItem(3)];
  state.boards = { venio: VENIO_BOARDS };
  state.details['VENIO-3'] = { ...cardItem(3), description: pmDoc('กด submit สองครั้งแล้วค้าง', 'เกิดบน Chrome'), commentCount: 2 };
  state.comments['VENIO-3'] = [
    { id: 'c9', authorName: 'สมชาย', authorIsServiceAccount: false, body: pmDoc('ยังเจออยู่'), createdAt: '2026-11-29T08:00:00Z' },
    { id: 'c8', authorName: 'บอท', authorIsServiceAccount: true, body: 'ข้อความธรรมดา', createdAt: '2026-11-28T08:00:00Z' },
  ];
  state.posted = [];
  state.fail = null;
}

async function testConfigAndCards(gora) {
  const { state } = gora;
  seedCards(state);
  const ctx = setupDesk(gora);
  const { desk } = ctx;
  const configFile = path.join(ctx.dataDir, 'gora.json');

  assert.deepStrictEqual(desk.status(), { configured: false, me: null, webBase: 'https://gora.go5.li' });
  await expectDeskError(desk.listCards(), 409, 'cards before a token');
  await expectDeskError(desk.getCard('VENIO-3'), 409, 'a card before a token');

  // A token Gora does not know answers userId null: refused, nothing saved.
  await expectDeskError(desk.configure('not-a-real-token'), 400, 'unknown token');
  assert.ok(!fs.existsSync(configFile), 'a refused token is not saved');
  await expectDeskError(desk.configure('has space'), 400, 'malformed token');
  await expectDeskError(desk.configure(42), 400, 'not text');
  state.fail = { method: 'GET', match: /^\/api\/me$/, status: 503, body: { error: 'maintenance' } };
  await expectGoraError(desk.configure(GOOD_TOKEN), 503, 'Gora down while checking');
  state.fail = null;

  assert.deepStrictEqual(await desk.configure(`  ${GOOD_TOKEN}\n`), { configured: true, me: { id: 'u-1', name: 'คนทดสอบ' }, webBase: 'https://gora.go5.li' });
  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.strictEqual(saved.token, GOOD_TOKEN);
  assert.deepStrictEqual(saved.me, { id: 'u-1', name: 'คนทดสอบ' });
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(configFile).mode & 0o777, 0o600, 'gora.json is private');

  // My open cards in Gora's board order, then the ones I finished in a running sprint (a card in
  // both shows once), each with its run summary; the project's first board; cached for a minute.
  state.requests = [];
  let list = await desk.listCards();
  assert.deepStrictEqual(list.cards.map((c) => c.key), ['VENIO-1', 'VENIO-3', 'VENIO-2', 'VENIO-5']);
  assert.strictEqual(list.cards[1].url, 'https://gora.go5.li/work-items/VENIO-3');
  assert.strictEqual(list.cards[1].run, null);
  assert.ok(!('token' in list.cards[0]));
  assert.deepStrictEqual(list.boards, {
    venio: {
      name: 'Venio board',
      columns: [
        { name: 'To Do', statusKeys: ['to_do', 'new'] },
        { name: 'In Progress', statusKeys: ['in-progress'] },
        { name: 'Done', statusKeys: ['done'] },
      ],
      sprints: ['Sprint 7'],
    },
  });
  assert.strictEqual(state.requests.length, 3, 'open cards, done cards, one board list per project');
  await desk.listCards();
  assert.strictEqual(state.requests.length, 3, 'the second list comes from the cache');
  state.items.push(cardItem(9));
  list = await desk.listCards({ refresh: true });
  assert.strictEqual(state.requests.length, 6, 'refresh fetches again');
  assert.deepStrictEqual(list.cards.map((c) => c.key), ['VENIO-1', 'VENIO-3', 'VENIO-2', 'VENIO-9', 'VENIO-5']);

  // The Done column and the boards only shape the page: Gora refusing them still lists my cards.
  state.fail = { method: 'GET', match: /^\/api\/(boards|work-items)$/, query: /complete=true|projectKey/, status: 500, body: { error: 'down' } };
  list = await desk.listCards({ refresh: true });
  assert.deepStrictEqual(list.cards.map((c) => c.key), ['VENIO-1', 'VENIO-3', 'VENIO-2', 'VENIO-9']);
  assert.deepStrictEqual(list.boards, {});
  state.fail = { method: 'GET', match: /^\/api\/work-items$/, query: /complete=false/, status: 500, body: { error: 'down' } };
  await expectGoraError(desk.listCards({ refresh: true }), 500, 'the open cards are the list');
  state.fail = null;

  // One card: description and comments as text for the prompt and as HTML for the page, newest
  // comment first, the latest 20 of them.
  state.requests = [];
  const detail = await desk.getCard('venio-3');
  assert.strictEqual(detail.card.key, 'VENIO-3');
  assert.strictEqual(detail.card.description, 'กด submit สองครั้งแล้วค้าง\n\nเกิดบน Chrome');
  assert.strictEqual(detail.card.descriptionHtml, '<p>กด submit สองครั้งแล้วค้าง</p><p>เกิดบน Chrome</p>');
  assert.strictEqual(detail.card.commentCount, 2);
  assert.deepStrictEqual(detail.comments.map((c) => [c.id, c.authorName, c.text, c.html, c.authorIsServiceAccount]), [
    ['c9', 'สมชาย', 'ยังเจออยู่', '<p>ยังเจออยู่</p>', false],
    ['c8', 'บอท', 'ข้อความธรรมดา', null, true],
  ]);
  assert.ok(state.requests.some((r) => r.path === '/api/work-items/VENIO-3/comments' && r.query === '?order=newest&take=20'));
  assert.strictEqual(detail.run, null);
  assert.strictEqual(detail.folder, null);
  await expectGoraError(desk.getCard('VENIO-404'), 404, 'a card Gora does not have');
  await expectDeskError(desk.getCard('not a key'), 400, 'a malformed key');

  // Signing out keeps nothing that opens Gora.
  assert.deepStrictEqual(await desk.configure(''), { configured: false, me: null, webBase: 'https://gora.go5.li' });
  assert.strictEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).token, '');
  await expectDeskError(desk.listCards(), 409, 'cards after signing out');
  desk.stop();
}

async function configuredDesk(gora, opts) {
  seedCards(gora.state);
  const ctx = setupDesk(gora, opts);
  await ctx.desk.configure(GOOD_TOKEN);
  return ctx;
}

async function testStepsAndMirror(gora) {
  const { state } = gora;
  const ctx = await configuredDesk(gora);
  const { desk, store, bridge } = ctx;
  const roomDir = fs.mkdtempSync(path.join(isolatedHome, 'repo-'));
  store.addRoom('room-a', { cwd: roomDir });
  store.addRoom('room-b', { cwd: roomDir });
  store.addRoom('room-closed', { lifecycle: 'history', status: 'closed' });

  // Refusals before any room holds the card.
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'investigate' }), 409, 'no room bound');
  await expectDeskError(desk.bindRoom('VENIO-3', 'room-nope'), 404, 'unknown room');
  await expectDeskError(desk.bindRoom('VENIO-3', 'room-closed'), 409, 'closed room');
  await expectDeskError(desk.bindRoom('VENIO-3', ''), 400, 'no room');
  assert.strictEqual(desk.runs.size, 0, 'a refused bind makes no run');

  // Bind: the run names the room, the room shows the card, the folder is remembered.
  let run = await desk.bindRoom('VENIO-3', 'room-a');
  assert.strictEqual(run.sessionId, 'room-a');
  assert.strictEqual(run.summary, 'การ์ดที่ 3');
  assert.strictEqual(run.projectKey, 'venio');
  assert.deepStrictEqual(store.sessions.get('room-a').card, { key: 'VENIO-3', summary: 'การ์ดที่ 3', stepKind: null, stepLabel: null, state: null });
  assert.strictEqual((await desk.getCard('VENIO-3')).folder, roomDir);
  assert.strictEqual((await desk.listCards()).cards.find((c) => c.key === 'VENIO-3').run.sessionId, 'room-a');

  // Validation of the step itself.
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'deploy' }), 400, 'unknown kind');
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'ask', note: '   ' }), 400, 'ask needs words');
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'plan', note: 'x'.repeat(2001) }), 400, 'note too long');
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'plan', note: 7 }), 400, 'note not text');

  // The room must be able to take a prompt now.
  const roomA = store.sessions.get('room-a');
  roomA.pid = null;
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'investigate' }), 409, 'no terminal');
  roomA.pid = 4242;
  for (const status of ['working', 'needs_input']) {
    roomA.status = status;
    await expectDeskError(desk.startStep('VENIO-3', { kind: 'investigate' }), 409, `room ${status}`);
  }
  roomA.status = 'idle';
  ctx.usageGuard.holding = true;
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'investigate' }), 423, 'usage hold');
  ctx.usageGuard.holding = false;
  state.fail = { method: 'GET', match: /VENIO-3$/, status: 500, body: { message: 'db down' } };
  await expectGoraError(desk.startStep('VENIO-3', { kind: 'investigate' }), 500, 'Gora fails while reading the card');
  state.fail = null;
  assert.strictEqual(bridge.calls.length, 0, 'nothing reached the room yet');
  assert.strictEqual(desk.runs.get('VENIO-3').steps.length, 0, 'no step for a refusal');

  // A step: one prompt into the room's terminal, recorded as running, shown on the room.
  ctx.transcripts.set('room-a', 'คำตอบรอบก่อน');
  run = await desk.startStep('VENIO-3', { kind: 'investigate', note: 'เน้น auth.js' });
  assert.strictEqual(bridge.calls.length, 1);
  assert.strictEqual(bridge.calls[0].sessionId, 'room-a');
  assert.deepStrictEqual(bridge.calls[0].opts, { noQueue: true });
  const cardFile = cardContextPath(desk.dataDir, 'VENIO-3');
  assert.ok(bridge.calls[0].text.includes('VENIO-3') && bridge.calls[0].text.includes(cardFile), 'the prompt points at the card file');
  const written = fs.readFileSync(cardFile, 'utf8');
  assert.ok(written.includes('กด submit สองครั้งแล้วค้าง') && written.includes('เกิดบน Chrome'), 'the card file holds the fresh description');
  assert.ok(written.includes('สมชาย · 2026-11-29') && written.includes('ยังเจออยู่'), 'and the fresh comments');
  assert.ok(bridge.calls[0].text.includes('เน้น auth.js'));
  const step = run.steps[0];
  assert.deepStrictEqual(Object.keys(step).sort(), ['answer', 'answeredAt', 'comment', 'draft', 'error', 'id', 'kind', 'note', 'sentAt', 'state']);
  assert.strictEqual(step.state, 'running');
  assert.strictEqual(step.kind, 'investigate');
  assert.deepStrictEqual(store.sessions.get('room-a').card, { key: 'VENIO-3', summary: 'การ์ดที่ 3', stepKind: 'investigate', stepLabel: 'หา root cause', state: 'running' });

  // One running step per card, and per room; the card cannot change rooms mid-step.
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'plan' }), 409, 'a step already running');
  await expectDeskError(desk.bindRoom('VENIO-3', 'room-b'), 409, 'no room change mid-step');
  await expectDeskError(desk.bindRoom('VENIO-2', 'room-a'), 409, 'the room is busy with another card');
  await expectDeskError(desk.openRoom('VENIO-3', roomDir), 409, 'no new room mid-step');

  // The room's next Stop answers it: answer, draft, the mirror. Nothing goes to Gora.
  store.stop('room-a', 'ไล่ดูแล้ว\n\n## สรุปสำหรับการ์ด\n\nสาเหตุคือ cache ใน `auth.js`');
  run = (await desk.getCard('VENIO-3')).run;
  assert.strictEqual(run.steps[0].state, 'answered');
  assert.ok(run.steps[0].answer.startsWith('ไล่ดูแล้ว'));
  assert.strictEqual(run.steps[0].draft, `สาเหตุคือ cache ใน \`auth.js\`\n\n${FOOTER}`);
  assert.ok(run.steps[0].answeredAt);
  assert.strictEqual(store.sessions.get('room-a').card.state, 'answered');
  assert.deepStrictEqual(state.posted, [], 'an answered step only makes a draft');
  assert.ok(!state.requests.some((r) => r.method !== 'GET'), 'the desk made no write to Gora');

  // A Stop with no text: the transcript, unless it still ends with the answer before the step.
  store.sessions.get('room-a').status = 'idle';
  ctx.transcripts.set('room-a', 'คำตอบรอบก่อน');
  await desk.startStep('VENIO-3', { kind: 'plan' });
  store.stop('room-a');
  run = desk.runs.get('VENIO-3');
  assert.strictEqual(run.steps[1].state, 'failed', 'the old answer is not this step');
  assert.ok(run.steps[1].error.includes('ไม่มีข้อความตอบ'));
  store.sessions.get('room-a').status = 'idle';
  await desk.startStep('VENIO-3', { kind: 'ask', note: 'สรุปให้หน่อย' });
  ctx.transcripts.set('room-a', 'คำตอบจาก transcript');
  store.stop('room-a');
  assert.strictEqual(run.steps[2].state, 'answered');
  assert.strictEqual(run.steps[2].answer, 'คำตอบจาก transcript');

  // A prompt that never reached the room: refused, the step failed with the reason.
  store.sessions.get('room-a').status = 'idle';
  bridge.reply = { ok: true, delivered: false, message: 'ยังส่งเข้า Terminal ไม่ได้' };
  let err = await expectDeskError(desk.startStep('VENIO-3', { kind: 'fix' }), 502, 'undelivered');
  assert.ok(err.message.includes('ยังส่งเข้า Terminal ไม่ได้'));
  assert.strictEqual(run.steps[3].state, 'failed');
  assert.strictEqual(store.sessions.get('room-a').card.state, 'failed');
  bridge.reply = new Error('bridge exploded');
  err = await expectDeskError(desk.startStep('VENIO-3', { kind: 'fix' }), 502, 'bridge throws');
  assert.ok(err.message.includes('bridge exploded'));
  bridge.reply = { ok: true, delivered: true, message: 'ส่งแล้ว' };

  // SessionEnd, archive and removal fail a running step.
  await desk.startStep('VENIO-3', { kind: 'fix' });
  store.hook('room-a', 'SessionEnd');
  assert.strictEqual(run.steps.at(-1).state, 'failed');
  assert.ok(run.steps.at(-1).error.includes('ปิด terminal'));
  await expectDeskError(desk.startStep('VENIO-3', { kind: 'fix' }), 409, 'room closed');

  await desk.bindRoom('VENIO-3', 'room-b');
  assert.strictEqual(store.sessions.get('room-a').card, null, 'the room it left shows no card');
  assert.strictEqual(store.sessions.get('room-b').card.key, 'VENIO-3');
  await desk.startStep('VENIO-3', { kind: 'plan' });
  store.archive('room-b');
  assert.strictEqual(run.steps.at(-1).state, 'failed');
  assert.ok(run.steps.at(-1).error.includes('เก็บเข้าประวัติ'));
  assert.strictEqual(run.sessionId, 'room-b', 'an archived room still holds the card');

  store.addRoom('room-c', { cwd: roomDir });
  await desk.bindRoom('VENIO-3', 'room-c');
  await desk.startStep('VENIO-3', { kind: 'plan' });
  store.remove('room-c');
  assert.strictEqual(run.steps.at(-1).state, 'failed');
  assert.ok(run.steps.at(-1).error.includes('ถูกลบ'));
  assert.strictEqual(run.sessionId, null, 'a removed room holds nothing');

  // A merge: the card follows its room, running step and mirror included.
  store.addRoom('room-d', { cwd: roomDir });
  store.addRoom('room-e', { cwd: roomDir });
  await desk.bindRoom('VENIO-3', 'room-d');
  await desk.startStep('VENIO-3', { kind: 'investigate' });
  store.merge('room-d', 'room-e');
  assert.strictEqual(run.sessionId, 'room-e');
  assert.deepStrictEqual(store.sessions.get('room-e').card, { key: 'VENIO-3', summary: 'การ์ดที่ 3', stepKind: 'investigate', stepLabel: 'หา root cause', state: 'running' });
  store.stop('room-e', 'ตอบหลังรวมห้อง');
  assert.strictEqual(run.steps.at(-1).state, 'answered');

  // A room holds one card: handing it another lets the first go.
  store.sessions.get('room-e').status = 'idle';
  await desk.bindRoom('VENIO-2', 'room-e');
  assert.strictEqual(desk.runs.get('VENIO-3').sessionId, null);
  assert.strictEqual(store.sessions.get('room-e').card.key, 'VENIO-2');

  // A new terminal room in the remembered folder.
  const opened = await desk.openRoom('VENIO-1');
  assert.deepStrictEqual(ctx.opened, [{ id: 'room-opened-1', cwd: roomDir, room: 'VENIO-1 การ์ดที่ 1', goal: 'การ์ด Gora VENIO-1' }]);
  assert.strictEqual(opened.sessionId, 'room-opened-1');
  assert.strictEqual(opened.run.sessionId, 'room-opened-1');
  assert.strictEqual(store.sessions.get('room-opened-1').card.key, 'VENIO-1');
  await expectDeskError(desk.openRoom('VENIO-1', path.join(roomDir, 'nope')), 400, 'a folder that is not there');
  state.items.push({ ...cardItem(50), projectKey: 'other' });
  await expectDeskError(desk.openRoom('VENIO-50'), 400, 'no folder known for the project');
  assert.strictEqual(ctx.opened.length, 1, 'no room made for a refusal');

  // Two presses at once send one step (the room has a WezTerm pane, no pid).
  const sentBefore = bridge.calls.length;
  const presses = await Promise.allSettled([desk.startStep('VENIO-1', { kind: 'plan' }), desk.startStep('VENIO-1', { kind: 'plan' })]);
  assert.deepStrictEqual(presses.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.strictEqual(presses.find((r) => r.status === 'rejected').reason.statusCode, 409);
  assert.strictEqual(desk.runs.get('VENIO-1').steps.length, 1);
  assert.strictEqual(bridge.calls.length, sentBefore + 1);
  desk.stop();
}

/** A step whose Stop never comes can be given up on; a late Stop then answers nothing. */
async function testCancel(gora) {
  const ctx = await configuredDesk(gora);
  const { desk, store, bridge } = ctx;
  store.addRoom('room-c', { cwd: fs.mkdtempSync(path.join(isolatedHome, 'repo-')) });
  await desk.bindRoom('VENIO-3', 'room-c');
  ctx.transcripts.set('room-c', 'คำตอบรอบก่อน');
  let run = await desk.startStep('VENIO-3', { kind: 'investigate' });
  const first = run.steps[0];
  await expectDeskError(() => desk.cancelStep('VENIO-3', 'step-nope'), 404, 'cancel: unknown step');
  await expectDeskError(() => desk.cancelStep('VENIO-404', first.id), 404, 'cancel: a card with no run');
  run = desk.cancelStep('VENIO-3', first.id);
  assert.strictEqual(run.steps[0].state, 'failed');
  assert.ok(/ยกเลิกแล้ว/.test(run.steps[0].error));
  assert.strictEqual(store.sessions.get('room-c').card.state, 'failed', 'the room mirror follows');
  await expectDeskError(() => desk.cancelStep('VENIO-3', first.id), 409, 'cancel: not running any more');
  store.stop('room-c', 'คำตอบที่มาช้า');
  run = (await desk.getCard('VENIO-3')).run;
  assert.strictEqual(run.steps[0].state, 'failed', 'a late Stop does not revive a cancelled step');
  assert.strictEqual(run.steps[0].answer, null);
  run = await desk.startStep('VENIO-3', { kind: 'plan' });
  assert.strictEqual(run.steps.length, 2);
  assert.strictEqual(run.steps[1].state, 'running', 'the card takes a new step after a cancel');
  assert.strictEqual(bridge.calls.length, 2);
  assert.deepStrictEqual(gora.state.posted, [], 'cancelling writes nothing to Gora');
}

async function testComments(gora) {
  const { state } = gora;
  const ctx = await configuredDesk(gora);
  const { desk, store } = ctx;
  store.addRoom('room-a');
  await desk.bindRoom('VENIO-3', 'room-a');
  const running = (await desk.startStep('VENIO-3', { kind: 'investigate' })).steps[0];

  await expectDeskError(desk.postComment('VENIO-3', { stepId: running.id, body: 'x' }), 409, 'a running step has no answer to post');
  await expectDeskError(desk.postComment('VENIO-3', { stepId: 'step-nope', body: 'x' }), 404, 'unknown step');
  await expectDeskError(desk.postComment('VENIO-1', { stepId: running.id, body: 'x' }), 404, 'a step of another card');
  await expectDeskError(desk.postComment('VENIO-3', { stepId: running.id, body: '  ' }), 400, 'empty body');
  await expectDeskError(desk.postComment('VENIO-3', { body: 'x' }), 400, 'no step');
  await expectDeskError(desk.postComment('VENIO-3', { stepId: running.id, body: 'x'.repeat(20001) }), 400, 'too long');

  store.stop('room-a', '## สรุปสำหรับการ์ด\nสาเหตุคือ cache');
  // What is posted is what the person confirmed (edited here), as a ProseMirror doc string.
  const confirmed = '## สาเหตุ\n\n**cache** ใน `auth.js`\n\n- ล้าง cache\n\n— สรุปโดย Claude ผ่าน Agent Mission Control';
  const result = await desk.postComment('VENIO-3', { stepId: running.id, body: `${confirmed}\n` });
  assert.strictEqual(state.posted.length, 1);
  assert.strictEqual(state.posted[0].key, 'VENIO-3');
  assert.strictEqual(typeof state.posted[0].body, 'string');
  const doc = JSON.parse(state.posted[0].body);
  assert.strictEqual(doc.type, 'doc');
  assert.deepStrictEqual(doc.content[0], { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'สาเหตุ' }] });
  assert.deepStrictEqual(doc.content[1].content[0], { type: 'text', text: 'cache', marks: [{ type: 'strong' }] });
  assert.strictEqual(doc.content[2].type, 'bullet_list');
  assert.deepStrictEqual(result.comment, { body: confirmed, postedAt: result.comment.postedAt, commentId: 'c-1' });
  assert.ok(result.comment.postedAt);
  assert.deepStrictEqual(desk.runs.get('VENIO-3').steps[0].comment, result.comment);

  // Again only on purpose.
  await expectDeskError(desk.postComment('VENIO-3', { stepId: running.id, body: confirmed }), 409, 'posted already');
  assert.strictEqual(state.posted.length, 1);
  const again = await desk.postComment('VENIO-3', { stepId: running.id, body: 'แก้ไขเพิ่มเติม', again: true });
  assert.strictEqual(state.posted.length, 2);
  assert.strictEqual(again.comment.commentId, 'c-2');

  // Gora refusing the post: its status, and the step keeps its last posted comment.
  state.fail = { method: 'POST', match: /comments$/, status: 403, body: { error: 'ไม่มีสิทธิ์ comment' } };
  const err = await expectGoraError(desk.postComment('VENIO-3', { stepId: running.id, body: 'อีก', again: true }), 403, 'Gora refuses');
  assert.strictEqual(err.message, 'ไม่มีสิทธิ์ comment');
  assert.strictEqual(desk.runs.get('VENIO-3').steps[0].comment.commentId, 'c-2');
  state.fail = null;

  // Two presses at once post once.
  store.sessions.get('room-a').status = 'idle';
  const second = (await desk.startStep('VENIO-3', { kind: 'plan' })).steps.at(-1);
  store.stop('room-a', 'แผน');
  const before = state.posted.length;
  const both = await Promise.allSettled([
    desk.postComment('VENIO-3', { stepId: second.id, body: 'แผน' }),
    desk.postComment('VENIO-3', { stepId: second.id, body: 'แผน' }),
  ]);
  assert.deepStrictEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.strictEqual(state.posted.length, before + 1);

  await desk.configure('');
  await expectDeskError(desk.postComment('VENIO-3', { stepId: second.id, body: 'x', again: true }), 409, 'not configured');
  desk.stop();
}

async function testPersistence(gora) {
  const ctx = await configuredDesk(gora);
  const { desk, store } = ctx;
  store.addRoom('room-a');
  store.addRoom('room-b');
  await desk.bindRoom('VENIO-3', 'room-a');
  await desk.startStep('VENIO-3', { kind: 'investigate' });
  await desk.bindRoom('VENIO-2', 'room-b');
  await desk.startStep('VENIO-2', { kind: 'plan' });
  desk.stop(); // writes gora-desk.json

  // After a restart: room-b is gone, and a room shows a card no run gives it.
  store.sessions.delete('room-b');
  store.addRoom('room-stale', { card: { key: 'VENIO-99', summary: 'เก่า', stepKind: null, stepLabel: null, state: null } });
  store.sessions.get('room-a').card = null;
  const again = ctx.make();
  assert.strictEqual(again.status().configured, true, 'the token survives a restart');
  assert.strictEqual(again.runs.get('VENIO-2').steps[0].state, 'failed', 'its room is gone');
  assert.strictEqual(again.runs.get('VENIO-3').steps[0].state, 'running', 'its room is still here');
  assert.strictEqual(store.sessions.get('room-a').card.state, 'running', 'the mirror is re-applied');
  assert.strictEqual(store.sessions.get('room-stale').card, null, 'a stale mirror is cleared');
  store.stop('room-a', '## สรุปสำหรับการ์ด\nตอบหลังเริ่มใหม่');
  assert.strictEqual(again.runs.get('VENIO-3').steps[0].draft, `ตอบหลังเริ่มใหม่\n\n${FOOTER}`);
  again.stop();
  const file = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'gora-desk.json'), 'utf8'));
  assert.strictEqual(file.version, 1);
  assert.deepStrictEqual(file.runs.map((r) => r.key).sort(), ['VENIO-2', 'VENIO-3']);
  assert.ok(!JSON.stringify(file).includes(GOOD_TOKEN), 'the runs file holds no token');
}

// ---------------------------------------------------------------------------------------------
// 4. The /api/gora/* routes, on the real server with a stub bridge
// ---------------------------------------------------------------------------------------------
const AMC_TOKEN = 'a'.repeat(48);
const UUID_A = '5f0c2a8e-1b2c-4d3e-8f90-a1b2c3d4e5f6';
const auth = { 'X-AMC-Token': AMC_TOKEN };
const responses = []; // every raw answer, to show the Gora token never left the server

function request(port, { method = 'GET', urlPath, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        responses.push(raw);
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
const get = (port, urlPath) => request(port, { urlPath, headers: auth });
const post = (port, urlPath, body) => request(port, { method: 'POST', urlPath, headers: { ...auth, 'Content-Type': 'application/json' }, body });

async function testHttp(gora) {
  const { createMissionControlServer } = require('../src/server');
  const { state } = gora;
  seedCards(state);
  const dataDir = fs.mkdtempSync(path.join(isolatedHome, 'http-'));
  const repo = fs.mkdtempSync(path.join(isolatedHome, 'http-repo-'));
  const { server, store, bridge, usageGuard, goraDesk } = createMissionControlServer({
    dataDir,
    token: AMC_TOKEN,
    disableScanner: true,
    offlineFile: path.join(dataDir, 'offline-events.jsonl'),
    goraDeskOptions: { apiBase: gora.url, saveDebounceMs: 5 },
  });
  assert.ok(goraDesk instanceof GoraDesk, 'the desk is exposed');
  // Never a real claude / wt.exe: the bridge's outward calls are recorded instead.
  const sent = [];
  const opened = [];
  bridge.dispatchCommand = async (sessionId, text, opts = {}) => {
    sent.push({ sessionId, text, opts });
    return { ok: true, delivered: true, message: 'ส่งแล้ว' };
  };
  bridge.openTerminalTab = async (sessionId, opts) => {
    opened.push({ sessionId, opts });
    return { ok: true, launcher: 'windows-terminal', message: 'เปิดแท็บแล้ว' };
  };
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    let res = await request(port, { urlPath: '/api/gora/status' });
    assert.strictEqual(res.status, 401, 'behind the API token like every /api route');

    res = await get(port, '/api/gora/status');
    assert.deepStrictEqual(res.json, { ok: true, configured: false, me: null, webBase: 'https://gora.go5.li' });
    res = await get(port, '/api/gora/cards');
    assert.strictEqual(res.status, 409);
    assert.ok(res.json.error.includes('Gora'));

    // Saving a token: checked with GET /api/me, a null userId refused.
    res = await post(port, '/api/gora/config', { token: 'not-a-real-token' });
    assert.strictEqual(res.status, 400);
    assert.ok(/[฀-๿]/.test(res.json.error));
    res = await post(port, '/api/gora/config', { token: GOOD_TOKEN });
    assert.strictEqual(res.status, 200, res.raw);
    assert.deepStrictEqual(res.json, { ok: true, configured: true, me: { id: 'u-1', name: 'คนทดสอบ' }, webBase: 'https://gora.go5.li' });
    assert.ok(state.requests.some((r) => r.path === '/api/me' && r.auth === `Bearer ${GOOD_TOKEN}`));
    res = await get(port, '/api/gora/status');
    assert.deepStrictEqual(Object.keys(res.json).sort(), ['configured', 'me', 'ok', 'webBase'], 'status says only this');
    res = await get(port, '/api/gora/config');
    assert.strictEqual(res.status, 404, 'no route reads the config back');

    // Cards.
    res = await get(port, '/api/gora/cards');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.json.cards.map((c) => c.key), ['VENIO-1', 'VENIO-3', 'VENIO-2', 'VENIO-5']);
    assert.deepStrictEqual(res.json.boards.venio.columns.map((c) => c.name), ['To Do', 'In Progress', 'Done']);
    assert.ok(res.json.fetchedAt);
    res = await get(port, '/api/gora/cards?refresh=1');
    assert.strictEqual(res.status, 200);
    res = await get(port, '/api/gora/cards/VENIO-3');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.card.description, 'กด submit สองครั้งแล้วค้าง\n\nเกิดบน Chrome');
    assert.strictEqual(res.json.comments[0].text, 'ยังเจออยู่');
    assert.strictEqual(res.json.comments[0].html, '<p>ยังเจออยู่</p>');
    assert.strictEqual(res.json.run, null);
    res = await get(port, '/api/gora/cards/VENIO-404');
    assert.strictEqual(res.status, 502, 'a Gora error is a 502');
    assert.strictEqual(res.json.goraStatus, 404);
    assert.ok(res.json.error.includes('ไม่พบการ์ด VENIO-404'), "with Gora's message");
    res = await get(port, '/api/gora/cards/not%20a%20key');
    assert.strictEqual(res.status, 400);
    res = await post(port, '/api/gora/cards/VENIO-3', {});
    assert.strictEqual(res.status, 405);

    // A new terminal room for the card; its terminal reports in through the hooks.
    res = await post(port, '/api/gora/cards/VENIO-3/steps', { kind: 'investigate' });
    assert.strictEqual(res.status, 409, 'no room bound');
    res = await post(port, '/api/gora/cards/VENIO-3/open-room', { cwd: repo });
    assert.strictEqual(res.status, 200, res.raw);
    const roomId = res.json.sessionId;
    assert.strictEqual(res.json.run.sessionId, roomId);
    assert.strictEqual(res.json.launchResult.ok, true);
    assert.deepStrictEqual(opened, [{ sessionId: roomId, opts: { cwd: repo, room: 'VENIO-3 การ์ดที่ 3', autoRunClaude: true } }]);
    assert.strictEqual(store.sessions.get(roomId).cwd, repo);
    assert.strictEqual(store.sessions.get(roomId).card.key, 'VENIO-3');
    res = await post(port, '/api/gora/cards/VENIO-3/steps', { kind: 'investigate' });
    assert.strictEqual(res.status, 409, 'no terminal yet');
    assert.ok(res.json.error.includes('terminal'));
    res = await post(port, '/api/hook', { session_id: UUID_A, cwd: repo, hook_event_name: 'SessionStart', claude_pid: 51515 });
    assert.strictEqual(res.json.sessionId, roomId, 'the hook found the card room');

    // Usage hold: 423, like /api/session/command.
    const realHolding = usageGuard.isHolding;
    usageGuard.isHolding = () => true;
    res = await post(port, '/api/gora/cards/VENIO-3/steps', { kind: 'investigate' });
    assert.strictEqual(res.status, 423);
    assert.strictEqual(res.json.held, true);
    usageGuard.isHolding = realHolding;

    // A step, then the Stop that answers it.
    res = await post(port, '/api/gora/cards/VENIO-3/steps', { kind: 'investigate', note: 'เริ่มที่ login' });
    assert.strictEqual(res.status, 200, res.raw);
    assert.strictEqual(res.json.run.steps[0].state, 'running');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].sessionId, roomId);
    assert.deepStrictEqual(sent[0].opts, { noQueue: true });
    assert.ok(sent[0].text.includes('VENIO-3') && sent[0].text.includes('เริ่มที่ login'));
    res = await get(port, '/api/state');
    assert.deepStrictEqual(res.json.sessions.find((s) => s.id === roomId).card, {
      key: 'VENIO-3',
      summary: 'การ์ดที่ 3',
      stepKind: 'investigate',
      stepLabel: 'หา root cause',
      state: 'running',
    });
    res = await post(port, '/api/gora/cards/VENIO-3/steps', { kind: 'plan' });
    assert.strictEqual(res.status, 409, 'a step already running');
    await post(port, '/api/hook', {
      session_id: UUID_A,
      cwd: repo,
      hook_event_name: 'Stop',
      last_assistant_message: 'ไล่แล้ว\n## สรุปสำหรับการ์ด\nสาเหตุคือ **cache**',
    });
    res = await get(port, '/api/gora/cards/VENIO-3');
    const step = res.json.run.steps[0];
    assert.strictEqual(step.state, 'answered');
    assert.strictEqual(step.draft, `สาเหตุคือ **cache**\n\n${FOOTER}`);
    assert.strictEqual(res.json.folder, repo, 'the folder is remembered for the project');
    assert.deepStrictEqual(state.posted, [], 'nothing is posted until the person confirms');

    // Binding a live room by id.
    const other = store.getOrCreateSession('room-live', { cwd: repo, pid: 777 });
    res = await post(port, '/api/gora/cards/VENIO-2/room', { sessionId: other.id });
    assert.strictEqual(res.status, 200, res.raw);
    assert.strictEqual(res.json.run.sessionId, other.id);
    res = await post(port, '/api/gora/cards/VENIO-2/room', { sessionId: 'room-nope' });
    assert.strictEqual(res.status, 404);

    // The comment: only this route posts, with the body the person confirmed.
    res = await post(port, '/api/gora/cards/VENIO-3/comment', { stepId: step.id, body: '' });
    assert.strictEqual(res.status, 400);
    res = await post(port, '/api/gora/cards/VENIO-3/comment', { stepId: step.id, body: 'สาเหตุคือ **cache** (แก้แล้ว)' });
    assert.strictEqual(res.status, 200, res.raw);
    assert.strictEqual(res.json.comment.commentId, 'c-1');
    assert.strictEqual(state.posted.length, 1);
    assert.deepStrictEqual(JSON.parse(state.posted[0].body), {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'สาเหตุคือ ' }, { type: 'text', text: 'cache', marks: [{ type: 'strong' }] }, { type: 'text', text: ' (แก้แล้ว)' }] }],
    });
    res = await post(port, '/api/gora/cards/VENIO-3/comment', { stepId: step.id, body: 'ซ้ำ' });
    assert.strictEqual(res.status, 409, 'posted already');
    state.fail = { method: 'POST', match: /comments$/, status: 403, body: { error: 'ไม่มีสิทธิ์' } };
    res = await post(port, '/api/gora/cards/VENIO-3/comment', { stepId: step.id, body: 'ซ้ำ', again: true });
    assert.strictEqual(res.status, 502);
    assert.strictEqual(res.json.goraStatus, 403);
    assert.ok(res.json.error.includes('ไม่มีสิทธิ์'));
    state.fail = null;
    res = await request(port, { method: 'POST', urlPath: '/api/gora/cards/VENIO-3/comment', headers: { ...auth, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.strictEqual(res.status, 415, 'JSON only');

    // Signing out.
    res = await post(port, '/api/gora/config', { token: '' });
    assert.deepStrictEqual(res.json, { ok: true, configured: false, me: null, webBase: 'https://gora.go5.li' });
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert.ok(fs.existsSync(path.join(dataDir, 'gora-desk.json')), 'runs are written on close');
  const leaked = responses.filter((raw) => raw.includes(GOOD_TOKEN));
  assert.deepStrictEqual(leaked, [], 'no answer ever carried the Gora token');
}

async function run() {
  const gora = await startFakeGora();
  try {
    await testClient(gora);
    testPromptAndDraft();
    await testConfigAndCards(gora);
    await testStepsAndMirror(gora);
    await testCancel(gora);
    await testComments(gora);
    await testPersistence(gora);
    await testHttp(gora);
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
