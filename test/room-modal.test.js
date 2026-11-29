/**
 * The overview's room modal: which room it shows (or when it closes) and what Esc closes first.
 * The rules are a pure block inside public/app.js; this loads exactly that block in a sandbox.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const start = src.indexOf('/* ---------- Room modal: rules');
const end = src.indexOf('/* ---------- Room modal ----------');
assert.ok(start !== -1 && end > start, 'room modal rules found in app.js');
const sandbox = {};
vm.runInNewContext(
  `${src.slice(start, end)}
   this.roomModalRoom = roomModalRoom;
   this.escapeLayer = escapeLayer;`,
  sandbox
);
const { roomModalRoom, escapeLayer } = sandbox;

const room = (id, extra = {}) => ({ id, room: `room ${id}`, lifecycle: 'live', ...extra });
const all = () => true;
const sessions = [room('a'), room('b'), room('old', { lifecycle: 'history' })];

/** Esc state with nothing open; `over` switches layers on. */
const esc = (over = {}) =>
  escapeLayer({ dragging: null, viewer: false, popover: null, ide: false, expanded: false, panel: null, typing: false, roomModal: null, ...over });

const tests = {
  'the modal shows its room while the overview is on screen'() {
    assert.strictEqual(roomModalRoom('grid', 'b', sessions, all).id, 'b');
  },
  'no room asked for: no modal'() {
    assert.strictEqual(roomModalRoom('grid', null, sessions, all), null);
  },
  'leaving the overview closes it (Live, search, automation)'() {
    for (const view of ['focus', 'search', 'automation']) assert.strictEqual(roomModalRoom(view, 'a', sessions, all), null, view);
  },
  'a room that is gone closes it'() {
    assert.strictEqual(roomModalRoom('grid', 'zzz', sessions, all), null);
    assert.strictEqual(roomModalRoom('grid', 'a', undefined, all), null);
  },
  'a room archived into history closes it (the overview shows live rooms only)'() {
    assert.strictEqual(roomModalRoom('grid', 'old', sessions, all), null);
  },
  'a room the filters hide closes it'() {
    assert.strictEqual(roomModalRoom('grid', 'a', sessions, (s) => s.id !== 'a'), null);
    assert.strictEqual(roomModalRoom('grid', 'b', sessions, (s) => s.id !== 'a').id, 'b');
  },
  'Esc with nothing open does nothing'() {
    assert.strictEqual(esc(), null);
  },
  'Esc closes the room modal'() {
    assert.strictEqual(esc({ roomModal: 'a' }), 'roomModal');
  },
  'Esc closes the modal even while typing in its composer (the draft is kept)'() {
    assert.strictEqual(esc({ roomModal: 'a', typing: true }), 'roomModal');
  },
  'Esc closes what opened inside the modal first: viewer, popover, IDE, focus mode, panel'() {
    const inModal = { roomModal: 'a' };
    assert.strictEqual(esc({ ...inModal, viewer: true, popover: 'model', ide: true, expanded: true, panel: 'files' }), 'viewer');
    assert.strictEqual(esc({ ...inModal, popover: 'model', ide: true, expanded: true, panel: 'files' }), 'popover');
    assert.strictEqual(esc({ ...inModal, ide: true, expanded: true, panel: 'files' }), 'ide');
    assert.strictEqual(esc({ ...inModal, expanded: true, panel: 'files' }), 'expanded');
    assert.strictEqual(esc({ ...inModal, panel: 'files' }), 'panel');
  },
  'a panel stays open while typing; then the modal behind it closes'() {
    assert.strictEqual(esc({ panel: 'files', typing: true }), null);
    assert.strictEqual(esc({ roomModal: 'a', panel: 'files', typing: true }), 'roomModal');
  },
  'a drag in progress is cancelled before anything else'() {
    assert.strictEqual(esc({ dragging: { id: 'a' }, viewer: true, roomModal: 'a' }), 'drag');
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}\n${err.stack}`);
  }
}
if (failed) {
  console.error(`❌ ${failed} room modal test(s) failed`);
  process.exit(1);
}
console.log('✅ Room modal checks passed!');
