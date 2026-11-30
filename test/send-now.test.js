/**
 * "Send it now" on a message waiting in Claude Code's queue.
 *
 * A message typed while Claude works waits for the turn to end. Claude Code binds Ctrl+X Ctrl+S
 * (and Ctrl+Enter, which terminals without extended keys flatten into a plain Enter) to
 * `chat:sendNow`, which delivers the whole queue at once —
 * code.claude.com/docs/en/interactive-mode, "Queue messages while Claude works", 2.1.275+.
 * The dashboard presses the chord in the room's terminal and leaves the queue to Claude Code,
 * so a chord that does not land changes nothing.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-sendnow-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { StateStore } = require('../src/state-store');
const { CommandBridge } = require('../src/command-bridge');

/* The button's rules are a pure block in public/app.js; this runs exactly that block. */
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const start = src.indexOf('/* ---------- Sub-agents and the queue: rules');
const end = src.indexOf('/* ---------- Sub-agents and the queue ---------- */');
assert.ok(start !== -1 && end > start, 'the sub-agent and queue rules are in app.js');
const sandbox = {};
vm.runInNewContext(
  `${src.slice(start, end)}
   this.queuedSendLabel = queuedSendLabel;
   this.liveAgents = liveAgents;
   this.LIVE_AGENT_ROWS = LIVE_AGENT_ROWS;`,
  sandbox
);
const { queuedSendLabel, liveAgents, LIVE_AGENT_ROWS } = sandbox;

/** A room with a terminal, and `queued` messages waiting in Claude Code's own queue. */
function room(queued, extra = {}) {
  const dir = fs.mkdtempSync(path.join(home, 'room-'));
  const store = new StateStore({ dataDir: path.join(dir, 'data'), saveDebounceMs: 0 });
  const s = store.getOrCreateSession('room-1', { cwd: dir });
  s.pid = 4242;
  s.queuedMessages = queued;
  Object.assign(s, extra);
  const keys = [];
  const bridge = new CommandBridge(store, {
    sendKey: async (pid, key) => (keys.push(`${pid}:${key}`), { ok: true }),
  });
  return { store, s, bridge, keys };
}

const at = (min) => new Date(Date.now() - min * 60 * 1000).toISOString();
const agent = (name, state, extra = {}) => ({ id: name, name, state, startedAt: at(5), ...extra });

const tests = {
  'the chord Claude Code listens for is what gets pressed'() {
    const { bridge, keys } = room(['ลองใหม่อีกที']);
    return bridge.sendQueuedNow('room-1').then((r) => {
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.delivered, true);
      assert.deepStrictEqual(keys, ['4242:ctrl-x', '4242:ctrl-s'], 'Ctrl+X then Ctrl+S, in that order');
    });
  },

  'a chord that does not reach the terminal says so and claims nothing'() {
    const dir = fs.mkdtempSync(path.join(home, 'room-dead-'));
    const store = new StateStore({ dataDir: path.join(dir, 'data'), saveDebounceMs: 0 });
    const s = store.getOrCreateSession('room-1', { cwd: dir });
    s.pid = 4242;
    s.queuedMessages = ['ลองใหม่อีกที'];
    const tried = [];
    const bridge = new CommandBridge(store, {
      sendKey: async (_pid, key) => (tried.push(key), { ok: false }),
    });
    return bridge.sendQueuedNow('room-1').then((r) => {
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.delivered, false);
      assert.deepStrictEqual(tried, ['ctrl-x'], 'the second key is not sent after the first failed');
      assert.match(r.message, /คิว/, 'and it says the message is still waiting');
    });
  },

  'nothing is pressed when there is nothing waiting, or no terminal'() {
    const empty = room([]);
    const noTerminal = room(['รอส่ง']);
    noTerminal.s.pid = null;
    return Promise.all([empty.bridge.sendQueuedNow('room-1'), noTerminal.bridge.sendQueuedNow('room-1')]).then(
      ([a, b]) => {
        assert.strictEqual(a.ok, false);
        assert.deepStrictEqual(empty.keys, [], 'an empty queue needs no keypress');
        assert.strictEqual(b.ok, false);
        assert.deepStrictEqual(noTerminal.keys, [], 'and neither does a room with no terminal');
      }
    );
  },

  'the button appears only where pressing a key can work, and names what it will send'() {
    const live = { id: 'r', pid: 4242, lifecycle: 'live' };
    assert.strictEqual(queuedSendLabel(live, 1), 'ส่งเลย');
    assert.strictEqual(queuedSendLabel(live, 3), 'ส่งทั้ง 3 ข้อความเลย', 'the chord sends the whole queue');
    assert.strictEqual(queuedSendLabel(live, 0), null, 'nothing waiting, no button');
    assert.strictEqual(queuedSendLabel({ ...live, pid: null }, 2), null, 'no terminal to press keys in');
    assert.strictEqual(queuedSendLabel({ ...live, lifecycle: 'history' }, 2), null, 'a closed room is read-only');
    assert.strictEqual(queuedSendLabel(null, 1), null);
  },

  'the room shows running sub-agents first, and one that just finished for a short while'() {
    const subs = [
      agent('old done', 'done', { completedAt: at(30) }),
      agent('just done', 'done', { completedAt: at(1) }),
      agent('started first', 'working', { startedAt: at(9) }),
      agent('started last', 'working', { startedAt: at(2) }),
      agent('stale', 'stale'),
    ];
    const shown = liveAgents({ subAgents: subs }).map((a) => a.name);
    assert.deepStrictEqual(shown, ['started last', 'started first', 'just done'], 'newest first, running first');
    assert.strictEqual(liveAgents({ subAgents: [] }).length, 0);
    assert.strictEqual(liveAgents({}).length, 0, 'a room with no sub-agents shows no block');
    assert.ok(LIVE_AGENT_ROWS >= 1);
  },
};

let failed = 0;
(async () => {
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log('  ok ', name);
    } catch (err) {
      failed += 1;
      console.error('  FAIL', name, '\n       ', err.message);
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  if (failed) {
    console.error(`❌ ${failed} send-now check(s) failed`);
    process.exit(1);
  }
  console.log('✅ Send-now checks passed!');
})();
