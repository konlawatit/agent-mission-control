/**
 * Sub-agents a room is running, start to finish.
 *
 * Claude Code runs an `Agent` call in the background: it answers the tool call with "Async agent
 * launched successfully" about a second after the sub-agent starts, and says nothing more until
 * the sub-agent ends. Reading that answer as a result marked every sub-agent "Completed" within
 * seconds, so a room running three of them looked idle.
 *
 * What a sub-agent is really doing lives beside the parent's transcript, in
 * `<session>/subagents/agent-<id>.meta.json` (gains `finished: true` at the end) and
 * `agent-<id>.jsonl` (its own messages). The shapes below are copied from real files written by
 * Claude Code 2.1.332.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-subagents-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { readSubAgents, isAsyncAgentLaunch } = require('../src/subagent-watch');
const transcriptParser = require('../src/transcript-parser');
const { parseTranscriptTail, clearCaches } = transcriptParser;
const { StateStore } = require('../src/state-store');

const at = (sec) => new Date(Date.UTC(2026, 10, 30, 3, 0, sec)).toISOString();

/** What Claude Code hands back the moment a background `Agent` call starts. */
const LAUNCH_RESULT = [
  {
    type: 'text',
    text:
      'Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it.)\nagentId: a11c0ffee\nThe agent is working in the background.',
  },
];

let roomSeq = 0;

/**
 * A room whose transcript starts one background sub-agent, with Claude Code's sub-agent folder
 * beside it. `meta` and `entries` say what that folder holds.
 */
function room({ meta, entries = [], toolUseId = 'toolu_sub1', result = LAUNCH_RESULT, agentId = 'a11c0ffee' } = {}) {
  const dir = path.join(home, `proj-${++roomSeq}`);
  const sessionId = 'd74c9ee1-0000-4000-8000-00000000000a';
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'แตก sub-agent ให้หน่อย' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: at(1),
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: toolUseId,
            name: 'Agent',
            input: { description: 'Clickable file links', subagent_type: 'pstack:poteto-agent', prompt: 'ทำลิงก์ไฟล์ให้กดได้' },
          },
        ],
      },
    }),
  ];
  if (result) {
    lines.push(
      JSON.stringify({
        type: 'user',
        timestamp: at(2),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: result }] },
      })
    );
  }
  fs.writeFileSync(transcript, lines.join('\n') + '\n');

  if (meta) {
    // In the order Claude Code writes them: the sub-agent's transcript appears when it starts,
    // and its meta file is rewritten when it ends.
    const subDir = path.join(dir, sessionId, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const logPath = path.join(subDir, `agent-${agentId}.jsonl`);
    const metaPath = path.join(subDir, `agent-${agentId}.meta.json`);
    fs.writeFileSync(logPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    if (meta.finished) {
      const ended = new Date(fs.statSync(logPath).birthtimeMs + 90 * 1000);
      fs.utimesSync(metaPath, ended, ended);
    }
  }
  clearCaches();
  return { dir, transcript, sessionId, agentId };
}

/** An entry of a sub-agent's own transcript: it called a tool. */
const ranTool = (name, input, sec) => ({
  parentUuid: null,
  isSidechain: true,
  agentId: 'a11c0ffee',
  type: 'assistant',
  timestamp: at(sec),
  message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${sec}`, name, input }] },
});

const META_RUNNING = {
  agentType: 'pstack:poteto-agent',
  isBuiltIn: false,
  worktreeBranch: 'worktree-agent-a11c0ffee',
  description: 'Clickable file links',
  toolUseId: 'toolu_sub1',
  spawnDepth: 1,
  requestShape: 'background',
  model: 'claude-opus-5-5-xhigh-fast',
};
const META_FINISHED = { ...META_RUNNING, finished: true };

const subsOf = (transcript, dir) => (parseTranscriptTail(transcript, dir) || {}).subAgents || [];
const one = (list) => {
  assert.strictEqual(list.length, 1, `one sub-agent, got ${list.length}`);
  return list[0];
};

const tests = {
  'the answer to a background Agent call is not a result'() {
    assert.strictEqual(isAsyncAgentLaunch(LAUNCH_RESULT), true, 'the launch notice is not a result');
    assert.strictEqual(isAsyncAgentLaunch('Async agent launched successfully. agentId: x'), true);
    assert.strictEqual(isAsyncAgentLaunch({ content: LAUNCH_RESULT }), true, 'however the hook wraps it');
    assert.strictEqual(isAsyncAgentLaunch('เสร็จแล้ว: แก้ 3 ไฟล์'), false, 'a real report is a result');
    assert.strictEqual(isAsyncAgentLaunch(null), false);
    assert.strictEqual(isAsyncAgentLaunch(undefined), false);
  },

  'a sub-agent that started and has not finished reads as working, with the tool it is on'() {
    const r = room({
      meta: META_RUNNING,
      entries: [ranTool('Read', { file_path: 'C:/repo/README.md' }, 10), ranTool('Bash', { command: 'npm test' }, 20)],
    });
    const sub = one(readSubAgents(r.transcript, transcriptParser));
    assert.strictEqual(sub.state, 'working');
    assert.strictEqual(sub.name, 'Sub-Agent: Clickable file links');
    assert.strictEqual(sub.tool, 'Bash: npm test', 'the newest tool, not the first');
    assert.strictEqual(sub.id, 'toolu_sub1', 'the parent tool call it belongs to');
    assert.strictEqual(sub.agentId, 'a11c0ffee');
    assert.strictEqual(sub.branch, 'worktree-agent-a11c0ffee');
    assert.strictEqual(sub.completedAt, null);
  },

  'it reads as done, with when it ended, once its meta file says finished'() {
    const r = room({ meta: META_FINISHED, entries: [ranTool('Read', { file_path: 'a.js' }, 10)] });
    const sub = one(readSubAgents(r.transcript, transcriptParser));
    assert.strictEqual(sub.state, 'done');
    assert.strictEqual(sub.tool, 'Completed');
    assert.ok(sub.completedAt, 'a finished sub-agent says when it finished');
    assert.strictEqual(
      Math.round((Date.parse(sub.completedAt) - Date.parse(sub.startedAt)) / 1000),
      90,
      'and how long it ran, from when its transcript appeared to when its meta file was closed'
    );
  },

  'one that went quiet without finishing is not reported as still working'() {
    // Older Claude Code never wrote `finished`, and a closed terminal leaves the same trace.
    const r = room({ meta: { agentType: 'general-purpose', description: 'Old run', toolUseId: 'toolu_sub1' } });
    const subDir = path.join(r.dir, r.sessionId, 'subagents');
    const old = Date.now() - 60 * 60 * 1000;
    for (const f of fs.readdirSync(subDir)) fs.utimesSync(path.join(subDir, f), new Date(old), new Date(old));
    const sub = one(readSubAgents(r.transcript, transcriptParser));
    assert.strictEqual(sub.state, 'stale', 'an hour of silence is not work in progress');

    // Going quiet is not a verdict: a sub-agent that writes again is working again.
    fs.appendFileSync(path.join(subDir, `agent-${r.agentId}.jsonl`), JSON.stringify(ranTool('Bash', { command: 'npm test' }, 50)) + '\n');
    assert.strictEqual(one(readSubAgents(r.transcript, transcriptParser)).state, 'working');
  },

  'the room keeps the sub-agent running while the launch notice sits in the transcript'() {
    // The bug this fixes: the notice arrives seconds after the start and used to end it.
    const r = room({ meta: META_RUNNING, entries: [ranTool('Grep', { pattern: 'queue' }, 10)] });
    const sub = one(subsOf(r.transcript, r.dir));
    assert.strictEqual(sub.state, 'working');
    assert.strictEqual(sub.role, 'ทำลิงก์ไฟล์ให้กดได้', 'the brief the parent gave it is kept');
    assert.strictEqual(sub.tool, 'Grep: queue');
  },

  'a sub-agent that answers for real still ends, folder or no folder'() {
    const report = [{ type: 'text', text: 'เสร็จแล้ว: ทำลิงก์ไฟล์ให้กดได้ใน 2 ไฟล์' }];
    const withFolder = room({ meta: META_FINISHED, result: report });
    assert.strictEqual(one(subsOf(withFolder.transcript, withFolder.dir)).state, 'done');

    const noFolder = room({ meta: null, result: report });
    const sub = one(subsOf(noFolder.transcript, noFolder.dir));
    assert.strictEqual(sub.state, 'done', 'a plain Task with a real result needs no folder');
    assert.ok(sub.resultSummary, 'and keeps what it said');
  },

  'a room with a sub-agent still running reports it to the dashboard'() {
    const r = room({ meta: META_RUNNING, entries: [ranTool('Bash', { command: 'npm test' }, 30)] });
    const store = new StateStore({ dataDir: path.join(home, 'store-live'), saveDebounceMs: 0 });
    const s = store.getOrCreateSession('room-live', { cwd: r.dir });
    s.transcriptPath = r.transcript;

    // The hooks of the launch, in order, exactly as Claude Code posts them.
    store.processHookEvent({
      hook_event_name: 'PreToolUse',
      session_id: 'room-live',
      cwd: r.dir,
      tool_name: 'Agent',
      tool_use_id: 'toolu_sub1',
      tool_input: { description: 'Clickable file links', subagent_type: 'pstack:poteto-agent', prompt: 'ทำลิงก์ไฟล์ให้กดได้' },
    });
    assert.strictEqual(store.sessions.get('room-live').subAgents[0].state, 'working', 'it starts working');

    store.processHookEvent({
      hook_event_name: 'PostToolUse',
      session_id: 'room-live',
      cwd: r.dir,
      tool_name: 'Agent',
      tool_use_id: 'toolu_sub1',
      tool_response: LAUNCH_RESULT,
    });
    const afterLaunch = store.sessions.get('room-live').subAgents;
    assert.strictEqual(afterLaunch.length, 1);
    assert.strictEqual(afterLaunch[0].state, 'working', 'the launch notice does not end it');
    assert.strictEqual(afterLaunch[0].tool, 'Bash: npm test', 'and the room says what it is on');
    assert.strictEqual(store.getSnapshot().metrics.activeSubAgents, 1);
  },

  'neither the turn ending nor a SubagentStop retires the wrong sub-agent'() {
    const r = room({ meta: META_RUNNING, entries: [ranTool('Read', { file_path: 'x.js' }, 30)] });
    const store = new StateStore({ dataDir: path.join(home, 'store-stop'), saveDebounceMs: 0 });
    const s = store.getOrCreateSession('room-stop', { cwd: r.dir });
    s.transcriptPath = r.transcript;
    store._enrichSessionFromTranscript(s);
    assert.strictEqual(s.subAgents[0].state, 'working');

    // SubagentStop does not name which sub-agent stopped; with several running, a guess retires
    // one that is still working. A background sub-agent also outlives the turn that started it.
    store.processHookEvent({ hook_event_name: 'SubagentStop', session_id: 'room-stop', cwd: r.dir });
    store.processHookEvent({ hook_event_name: 'Stop', session_id: 'room-stop', cwd: r.dir });
    assert.strictEqual(store.sessions.get('room-stop').subAgents[0].state, 'working');

    // It ends when Claude Code says it ended.
    fs.writeFileSync(path.join(r.dir, r.sessionId, 'subagents', `agent-${r.agentId}.meta.json`), JSON.stringify(META_FINISHED));
    clearCaches();
    store._enrichSessionFromTranscript(store.sessions.get('room-stop'));
    const done = store.sessions.get('room-stop').subAgents[0];
    assert.strictEqual(done.state, 'done');
    assert.ok(done.completedAt, 'and the room can say when');
    assert.strictEqual(store.getSnapshot().metrics.activeSubAgents, 0);
  },

  'a sub-agent moving is noticed even though the parent transcript has not changed'() {
    // The parent writes nothing while a background sub-agent works, so a reading cached on the
    // parent's file alone would never change.
    const r = room({ meta: META_RUNNING, entries: [ranTool('Read', { file_path: 'first.js' }, 10)] });
    assert.strictEqual(one(subsOf(r.transcript, r.dir)).tool, 'Read: first.js');

    const log = path.join(r.dir, r.sessionId, 'subagents', `agent-${r.agentId}.jsonl`);
    fs.appendFileSync(log, JSON.stringify(ranTool('Bash', { command: 'npm test' }, 40)) + '\n');
    assert.strictEqual(one(subsOf(r.transcript, r.dir)).tool, 'Bash: npm test', 'without clearing any cache');
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log('  ok ', name);
  } catch (err) {
    failed += 1;
    console.error('  FAIL', name, '\n       ', err.message);
  }
}
fs.rmSync(home, { recursive: true, force: true });
if (failed) {
  console.error(`❌ ${failed} sub-agent check(s) failed`);
  process.exit(1);
}
console.log('✅ Sub-agent checks passed!');
