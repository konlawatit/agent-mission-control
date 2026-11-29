/**
 * The "การ์ด Gora" tab's rules: which room holds a card, what the list shows, why a step button
 * is off, and the post button's words. The rules are a pure block inside public/app.js; this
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
   this.GORA_STEPS = GORA_STEPS;`,
  sandbox
);
const { goraHolders, goraFilterCards, goraStepBlock, goraPostLabel, goraCardChipText, GORA_STEPS } = sandbox;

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
