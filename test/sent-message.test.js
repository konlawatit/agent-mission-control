/**
 * A message sent from the dashboard shows in the chat as soon as Claude writes it down.
 *
 * Claude Code appends the prompt to its transcript a moment after the terminal takes it, which is
 * after the dashboard has marked the room working. The chat reads the transcript, so unless the
 * server looks again, the room says "thinking" while the message itself is missing until some
 * later hook or terminal scan happens to re-read the file.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-sent-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { StateStore } = require('../src/state-store');
const { CommandBridge } = require('../src/command-bridge');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 1500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(15);
  }
  return fn();
};

const user = (text, at) => JSON.stringify({ type: 'user', timestamp: at, message: { role: 'user', content: text } });
const reply = (text, at) =>
  JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const stamp = (i) => new Date(Date.UTC(2026, 10, 30, 9, 0, i)).toISOString();

/** A room that has talked for a while, with a transcript on disk and a terminal to type into. */
function longConversation(name) {
  const dir = path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  const lines = [];
  for (let i = 0; i < 40; i++) lines.push(user(`คำถามที่ ${i}`, stamp(i * 2)), reply(`คำตอบที่ ${i}`, stamp(i * 2 + 1)));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const store = new StateStore({ dataDir: path.join(home, `${name}-data`), saveDebounceMs: 0, promptWatchIntervalMs: 20, promptWatchMs: 600 });
  const room = store.getOrCreateSession(`room-${name}`, { cwd: dir });
  room.pid = 4242;
  room.transcriptPath = file;
  room.status = 'done';
  store._enrichSessionFromTranscript(room);
  const typed = [];
  const bridge = new CommandBridge(store, { sendText: async (_pid, t) => (typed.push(t), { ok: true }) });
  return { store, room, file, bridge, typed };
}

const tests = {
  async 'a sent message appears in the preview once Claude has written it, with no hook or scan'() {
    const { store, room, file, bridge, typed } = longConversation('echo');
    assert.ok(room.screenPreview.includes('คำตอบที่ 39'), 'the old conversation is on screen');
    const changes = [];
    store.on('change', (e) => changes.push(e));

    await bridge.dispatchCommand(room.id, 'ช่วยสรุปให้หน่อย');
    assert.deepStrictEqual(typed, ['ช่วยสรุปให้หน่อย']);
    assert.strictEqual(room.status, 'working');

    await sleep(60); // Claude takes the prompt and writes it down a moment later
    fs.appendFileSync(file, user('ช่วยสรุปให้หน่อย', stamp(100)) + '\n');

    assert.ok(
      await until(() => room.screenPreview.includes('🧑 คุณ: ช่วยสรุปให้หน่อย')),
      'the message is in the chat soon after Claude wrote it'
    );
    assert.ok(changes.length > 0, 'and the dashboard was told');
  },

  async 'a message sent while Claude works shows where it waits in the queue'() {
    const { store, room, file, bridge } = longConversation('queued');
    room.status = 'working';
    room.terminalBusy = true;
    await bridge.dispatchCommand(room.id, 'แล้วก็เช็ค test ด้วย');
    await sleep(40);
    fs.appendFileSync(
      file,
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(101), content: 'แล้วก็เช็ค test ด้วย' }) + '\n'
    );
    assert.ok(
      await until(() => (room.queuedMessages || []).some((q) => String(q).includes('แล้วก็เช็ค test ด้วย'))),
      'the queued message is shown'
    );
    store.removeAllListeners();
  },

  async 'the watch ends: a prompt Claude never writes does not keep the server polling'() {
    const { store, room, bridge } = longConversation('quiet');
    await bridge.dispatchCommand(room.id, 'ข้อความที่ไม่เคยถูกเขียนลง transcript');
    assert.ok(store._promptWatches.size === 1, 'watching while it waits');
    assert.ok(await until(() => store._promptWatches.size === 0, 1500), 'gives up after the window');
  },

  async 'once the message is seen the watch ends at once'() {
    const { store, room, file, bridge } = longConversation('seen');
    await bridge.dispatchCommand(room.id, 'เสร็จแล้วบอกด้วย');
    fs.appendFileSync(file, user('เสร็จแล้วบอกด้วย', stamp(102)) + '\n');
    assert.ok(await until(() => store._promptWatches.size === 0, 300), 'stops well before the window ends');
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL  ${name}\n${err.stack}`);
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  if (failed) {
    console.error(`❌ ${failed} sent-message check(s) failed`);
    process.exit(1);
  }
  console.log('✅ Sent message checks passed!');
  process.exit(0);
})();
