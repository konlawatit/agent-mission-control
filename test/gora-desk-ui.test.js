/**
 * The "การ์ด Gora" tab's rules: which room holds a card, what the board shows and in which
 * column, the sprint filter, why a step button is off, and the post button's words. The rules are a pure block inside public/app.js; this
 * loads exactly that block in a sandbox.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const start = src.indexOf('/* ---------- Gora desk: rules');
const end = src.indexOf('/* ---------- Gora desk ---------- */');
assert.ok(start !== -1 && end > start, 'Gora desk rules found in app.js');
const sandbox = {};
vm.runInNewContext(
  `${src.slice(start, end)}
   this.goraHolders = goraHolders;
   this.goraFilterCards = goraFilterCards;
   this.goraStepBlock = goraStepBlock;
   this.goraPostLabel = goraPostLabel;
   this.goraCardChipText = goraCardChipText;
   this.goraBoardColumns = goraBoardColumns;
   this.goraSprintOptions = goraSprintOptions;
   this.goraDefaultSprint = goraDefaultSprint;
   this.goraCategory = goraCategory;
   this.GORA_STEPS = GORA_STEPS;`,
  sandbox
);
const {
  goraHolders,
  goraFilterCards,
  goraStepBlock,
  goraPostLabel,
  goraCardChipText,
  goraBoardColumns,
  goraSprintOptions,
  goraDefaultSprint,
  goraCategory,
  GORA_STEPS,
} = sandbox;

const card = (key, projectKey, summary) => ({ key, projectKey, summary });
const cards = [card('VENIO-3', 'venio', 'หน้า Login ค้าง'), card('CPT-9', 'cpt', 'ใบแจ้งหนี้ซ้ำ'), card('VENIO-1', 'venio', 'export ช้า')];
const room = (id, extra = {}) => ({ id, room: id, lifecycle: 'live', status: 'idle', pid: 4242, ...extra });
const keys = (list) => [...list].map((c) => c.key);

const tests = {
  'the step buttons are the three steps, in order'() {
    assert.deepStrictEqual([...GORA_STEPS].map((s) => s.kind), ['investigate', 'plan', 'fix']);
    assert.deepStrictEqual([...GORA_STEPS].map((s) => s.label), ['หา root cause', 'เสนอวิธีแก้', 'เริ่มแก้ไข']);
  },
  'a card is held by the room whose card mirror names it; a live room wins over a closed one'() {
    const holders = goraHolders([
      room('old', { lifecycle: 'history', card: { key: 'VENIO-3' } }),
      room('a', { card: { key: 'VENIO-3' } }),
      room('b', { card: null }),
      room('c', { card: { key: 'CPT-9' } }),
      room('d', { lifecycle: 'history', card: { key: 'VENIO-1' } }),
    ]);
    assert.strictEqual(holders.get('VENIO-3').id, 'a');
    assert.strictEqual(holders.get('CPT-9').id, 'c');
    assert.strictEqual(holders.get('VENIO-1').id, 'd', 'a closed room still holds its card');
    assert.strictEqual(holders.size, 3);
    assert.strictEqual(goraHolders(undefined).size, 0);
  },
  'search matches the key or the summary, ignoring case'() {
    assert.deepStrictEqual(keys(goraFilterCards(cards, { q: 'venio-3' })), ['VENIO-3']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { q: ' login ' })), ['VENIO-3']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { q: 'ซ้ำ' })), ['CPT-9']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { q: '' })), ['VENIO-3', 'CPT-9', 'VENIO-1'], 'order kept');
    assert.deepStrictEqual(keys(goraFilterCards(cards, { q: 'nothing' })), []);
  },
  'the project filter and "มีห้องรับผิดชอบ" narrow the list'() {
    assert.deepStrictEqual(keys(goraFilterCards(cards, { project: 'venio' })), ['VENIO-3', 'VENIO-1']);
    const holders = goraHolders([room('a', { card: { key: 'VENIO-1' } })]);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { held: true }, holders)), ['VENIO-1']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { held: true, project: 'cpt' }, holders)), []);
  },
  'a step is refused for the same reasons the server refuses it'() {
    const run = { key: 'VENIO-3', sessionId: 'a', steps: [{ state: 'answered' }] };
    assert.strictEqual(goraStepBlock(room('a'), run), '', 'an idle live room with a terminal');
    assert.strictEqual(goraStepBlock(room('a', { pid: null, paneId: '4' }), run), '', 'a WezTerm pane is a terminal');
    assert.strictEqual(goraStepBlock(room('a', { pid: null, wrapperConnected: true }), run), '', 'so is the amc wrapper');
    const blocked = [
      ['no run', null, room('a')],
      ['no room bound', { ...run, sessionId: null }, room('a')],
      ['room gone', run, null],
      ['room closed', run, room('a', { lifecycle: 'history' })],
      ['no terminal', run, room('a', { pid: null })],
      ['a step running', { ...run, steps: [{ state: 'running' }] }, room('a')],
      ['the room says the step is running', run, room('a', { card: { key: 'VENIO-3', state: 'running' } })],
      ['room working', run, room('a', { status: 'working' })],
      ['room waiting on a question', run, room('a', { status: 'needs_input' })],
    ];
    for (const [label, r, rm] of blocked) {
      const reason = goraStepBlock(rm, r);
      assert.ok(reason && /[฀-๿]/.test(reason), `${label}: a Thai reason (${reason})`);
    }
    assert.strictEqual(goraStepBlock(room('a', { card: { key: 'CPT-9', state: 'running' } }), run), '', "another card's mirror is not this card");
  },
  'posting a second time says so'() {
    assert.strictEqual(goraPostLabel({ comment: null }), 'ส่งเป็น comment');
    assert.strictEqual(goraPostLabel({ comment: { body: 'x' } }), 'ส่งอีกครั้ง');
  },
  "a room's card chip names the card, the step and its state"() {
    assert.strictEqual(goraCardChipText({ key: 'VENIO-3', stepLabel: 'หา root cause', state: 'running' }), 'VENIO-3 · หา root cause · กำลังทำ');
    assert.strictEqual(goraCardChipText({ key: 'VENIO-3', stepLabel: 'เสนอวิธีแก้', state: 'answered' }), 'VENIO-3 · เสนอวิธีแก้ · ตอบแล้ว');
    assert.strictEqual(goraCardChipText({ key: 'VENIO-3', stepLabel: null, state: null }), 'VENIO-3');
    assert.strictEqual(goraCardChipText(null), '');
  },

  "the board's columns are the project's board columns, in Gora's order, empty ones included"() {
    const boards = {
      cpt: {
        columns: [
          { name: 'To Do', statusKeys: ['to_do', 'new'] },
          { name: 'In Progress', statusKeys: ['investigate', 'in_progress'] },
          { name: 'Ready to Verify', statusKeys: ['ready_to_verify'] },
          { name: 'Testing', statusKeys: ['testing'] },
          { name: 'Done', statusKeys: ['done'] },
        ],
      },
    };
    const c = (key, statusKey, statusCategoryKey, statusName = statusKey) => ({ key, projectKey: 'cpt', statusKey, statusName, statusCategoryKey });
    const cols = goraBoardColumns(
      [c('CPT-1', 'testing', 'in_progress'), c('CPT-2', 'new', 'to_do'), c('CPT-3', 'to_do', 'to_do'), c('CPT-4', 'testing', 'in_progress'), c('CPT-5', 're_open', 'in_progress', 'Re Open')],
      boards,
      ['cpt']
    );
    assert.deepStrictEqual(
      [...cols].map((col) => [col.name, [...col.cards].map((x) => x.key), col.tone]),
      [
        ['To Do', ['CPT-2', 'CPT-3'], 'todo'],
        ['In Progress', [], 'work'],
        ['Ready to Verify', [], 'work'],
        ['Re Open', ['CPT-5'], 'work'],
        ['Testing', ['CPT-1', 'CPT-4'], 'work'],
        ['Done', [], 'done'],
      ],
      'a status no column holds gets its own column by its category; cards keep their order'
    );
  },
  "projects' columns merge by name; a project with no board shows its statuses"() {
    const boards = {
      cpt: { columns: [{ name: 'To Do', statusKeys: ['to_do'] }, { name: 'In Progress', statusKeys: ['in_progress'] }, { name: 'Done', statusKeys: ['done'] }] },
      etg: { columns: [{ name: 'to do', statusKeys: ['new'] }, { name: 'Done', statusKeys: ['closed'] }] },
    };
    const cards = [
      { key: 'ETG-1', projectKey: 'etg', statusKey: 'new', statusCategoryKey: 'to_do' },
      { key: 'CPT-1', projectKey: 'cpt', statusKey: 'to_do', statusCategoryKey: 'to_do' },
      { key: 'DEV-1', projectKey: 'dev', statusKey: 'doing', statusName: 'Doing', statusCategoryKey: 'in_progress' },
      { key: 'DEV-2', projectKey: 'dev', statusKey: 'shipped', statusName: 'Shipped', statusCategoryKey: 'done' },
    ];
    const cols = goraBoardColumns(cards, boards, ['etg', 'cpt', 'dev']);
    assert.deepStrictEqual(
      [...cols].map((col) => [col.name, [...col.cards].map((x) => x.key)]),
      [
        ['to do', ['ETG-1', 'CPT-1']],
        ['In Progress', []],
        ['Doing', ['DEV-1']],
        ['Shipped', ['DEV-2']],
        ['Done', []],
      ],
      'a status of its own sits inside the board: after the first column, before the last'
    );
    assert.deepStrictEqual([...goraBoardColumns([], {}, [])], [], 'nothing to show');
    assert.deepStrictEqual(
      [...goraBoardColumns([{ key: 'X-1', statusName: 'Open' }], undefined, ['x'])].map((col) => col.name),
      ['Open'],
      'no boards at all'
    );
  },
  'the sprint filter opens on the running sprint, and offers every card, each sprint and no sprint'() {
    const running = new Set(['PP 5.32']);
    const cards = [
      { key: 'A', sprintName: 'PP 5.32' },
      { key: 'B', sprintName: null },
      { key: 'C', sprintName: 'Backlog 2026' },
      { key: 'D', sprintName: 'PP 5.32' },
    ];
    assert.deepStrictEqual(
      [...goraSprintOptions(cards, running)].map((o) => ({ ...o })),
      [
        { value: '@active', label: 'PP 5.32 · กำลังวิ่ง', count: 2 },
        { value: '@all', label: 'ทุก sprint', count: 4 },
        { value: 's:Backlog 2026', label: 'Backlog 2026', count: 1 },
        { value: '@none', label: 'ไม่อยู่ใน sprint', count: 1 },
      ]
    );
    assert.strictEqual(goraDefaultSprint(cards, running), '@active');
    assert.strictEqual(goraDefaultSprint(cards, new Set()), '@all', 'no running sprint holds my cards');
    assert.deepStrictEqual(keys(goraFilterCards(cards, { sprint: '@active' }, new Map(), running)), ['A', 'D']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { sprint: 's:Backlog 2026' }, new Map(), running)), ['C']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, { sprint: '@none' }, new Map(), running)), ['B']);
    assert.deepStrictEqual(keys(goraFilterCards(cards, {}, new Map(), running)), ['A', 'B', 'C', 'D'], 'every sprint by default');
    assert.deepStrictEqual([...goraSprintOptions([], running)].map((o) => o.value), ['@all']);
  },
  'a status category reads as one of three tones'() {
    assert.deepStrictEqual(['to_do', 'new', 'in_progress', 'in-progress', 'done', '', null].map(goraCategory), ['todo', 'todo', 'work', 'work', 'done', 'work', 'work']);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}\n${err.stack}`);
  }
}
if (failed) {
  console.error(`❌ Gora desk tab checks failed: ${failed}`);
  process.exitCode = 1;
} else {
  console.log('✅ Gora desk tab checks passed!');
}
