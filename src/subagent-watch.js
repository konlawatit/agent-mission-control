const fs = require('fs');
const path = require('path');

/**
 * Live sub-agents, read from the folder Claude Code keeps beside a session's transcript:
 *
 *   ~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.meta.json   what it is
 *   ~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl       what it has done
 *
 * This folder is the only place that says whether a sub-agent is still working. The parent's
 * transcript cannot: an `Agent` call runs in the background, so its tool_result arrives a second
 * after the sub-agent starts and reads "Async agent launched successfully", not "finished". The
 * meta file gains `finished: true` when the sub-agent really ends.
 */

// How far back into a sub-agent's transcript to look for what it is doing now.
const TAIL_BYTES = 64 * 1024;
// A sub-agent that has not written for this long, and never said it finished, is not running:
// the terminal was closed, or an older Claude Code ended it without writing `finished`.
const STALE_MS = 15 * 60 * 1000;
// Newest first; a long session can hold hundreds of finished sub-agents.
const MAX_AGENTS = 24;
const AGENT_FILE_RE = /^agent-([A-Za-z0-9_-]+)\.meta\.json$/;

// Derived tails, keyed by file identity: a finished sub-agent is read once and never again.
const tailCache = new Map();
const TAIL_CACHE_MAX = 200;

/** The tool_result Claude Code returns the moment a background `Agent` call starts. */
const ASYNC_LAUNCH_RE = /Async agent launched successfully/;

/**
 * Whether a PostToolUse response (or a transcript tool_result) only says a background sub-agent
 * started. Such a result is not a completion, so nothing may mark the sub-agent done on it.
 */
function isAsyncAgentLaunch(toolResponse) {
  if (toolResponse == null) return false;
  if (typeof toolResponse === 'string') return ASYNC_LAUNCH_RE.test(toolResponse);
  try {
    return ASYNC_LAUNCH_RE.test(JSON.stringify(toolResponse));
  } catch {
    return false;
  }
}

/** `<dir>/<sessionId>.jsonl` -> `<dir>/<sessionId>/subagents`, which may not exist. */
function subAgentsDirFor(transcriptPath) {
  if (!transcriptPath) return null;
  const file = String(transcriptPath);
  if (!file.endsWith('.jsonl')) return null;
  return path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
}

/** The sub-agent files of a session, newest transcript first, capped at MAX_AGENTS. */
function listAgentFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    const match = name.match(AGENT_FILE_RE);
    if (!match) continue;
    const metaPath = path.join(dir, name);
    const logPath = path.join(dir, `agent-${match[1]}.jsonl`);
    let metaStat;
    try {
      metaStat = fs.statSync(metaPath);
    } catch {
      continue;
    }
    let logStat = null;
    try {
      logStat = fs.statSync(logPath);
    } catch {}
    items.push({ agentId: match[1], metaPath, metaStat, logPath, logStat });
  }
  items.sort(
    (a, b) =>
      (b.logStat ? b.logStat.mtimeMs : b.metaStat.mtimeMs) -
      (a.logStat ? a.logStat.mtimeMs : a.metaStat.mtimeMs)
  );
  return items.slice(0, MAX_AGENTS);
}

/**
 * A cheap fingerprint of a session's sub-agent folder. A running sub-agent writes to its own
 * transcript and not to its parent's, so without this a cache keyed on the parent's file would
 * never notice it moving.
 */
function subAgentsSignature(transcriptPath) {
  const dir = subAgentsDirFor(transcriptPath);
  if (!dir) return '';
  return listAgentFiles(dir)
    .map((it) => `${it.agentId}:${it.metaStat.mtimeMs}:${it.logStat ? `${it.logStat.mtimeMs}:${it.logStat.size}` : 'none'}`)
    .join('|');
}

/** The newest line of a sub-agent's transcript, ignoring one cut at the start of the window. */
function tailLines(logPath, size) {
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(logPath, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buf.toString('utf8').split('\n');
  if (start > 0) lines.shift();
  return lines;
}

/**
 * What a sub-agent is doing, from the newest entry of its transcript that shows work: the tool it
 * called, else the words it wrote. `inferTool` keeps the badge wording the rest of the dashboard
 * uses (it is `inferWorkflowFromTool`, passed in to keep this module free of its own imports).
 */
function readTail(logPath, logStat, inferTool, summarize) {
  if (!logStat || !logStat.size) return { tool: null, lastActivityAt: null };
  const key = `${logPath}:${logStat.mtimeMs}:${logStat.size}`;
  const hit = tailCache.get(key);
  if (hit) return hit;

  let out = { tool: null, lastActivityAt: null };
  try {
    const lines = tailLines(logPath, logStat.size);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith('{')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = entry.message;
      if (!msg || (msg.role || entry.type) !== 'assistant' || !Array.isArray(msg.content)) continue;
      const tool = msg.content.find((b) => b.type === 'tool_use' && b.name);
      const text = msg.content.find((b) => b.type === 'text' && b.text && b.text.trim());
      if (tool) {
        out = { tool: inferTool(tool.name, tool.input || {}).toolBadge, lastActivityAt: entry.timestamp || null };
        break;
      }
      if (text) {
        out = { tool: summarize(text.text.trim(), 60), lastActivityAt: entry.timestamp || null };
        break;
      }
    }
  } catch {
    out = { tool: null, lastActivityAt: null };
  }
  tailCache.set(key, out);
  if (tailCache.size > TAIL_CACHE_MAX) {
    for (const k of Array.from(tailCache.keys()).slice(0, tailCache.size - TAIL_CACHE_MAX)) {
      tailCache.delete(k);
    }
  }
  return out;
}

/**
 * Every sub-agent of a session, newest first, in the shape the dashboard keeps in
 * `session.subAgents`. `state` is `working` while it runs, `done` once its meta file says
 * `finished`, and `stale` when it stopped writing without ever saying so.
 *
 * `deps` carries the two transcript-parser helpers this uses, so the parser can require this
 * module without a cycle.
 */
function readSubAgents(transcriptPath, deps, options = {}) {
  const dir = subAgentsDirFor(transcriptPath);
  if (!dir) return [];
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const { inferWorkflowFromTool: inferTool, summarizeText: summarize } = deps;
  const out = [];

  for (const item of listAgentFiles(dir)) {
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(item.metaPath, 'utf8'));
    } catch {
      continue;
    }
    if (!meta || typeof meta !== 'object') continue;

    const lastWriteMs = item.logStat ? item.logStat.mtimeMs : item.metaStat.mtimeMs;
    const finished = meta.finished === true;
    const stale = !finished && now - lastWriteMs > STALE_MS;
    const state = finished ? 'done' : stale ? 'stale' : 'working';
    const tail = state === 'working' ? readTail(item.logPath, item.logStat, inferTool, summarize) : null;
    // The meta file is rewritten when the sub-agent ends, so its own birth time is lost; the
    // transcript's is when the sub-agent actually started.
    const startedMs = item.logStat ? item.logStat.birthtimeMs : item.metaStat.birthtimeMs;
    const description = typeof meta.description === 'string' && meta.description.trim()
      ? meta.description.trim()
      : meta.agentType || 'Sub-Agent Worker';

    out.push({
      // Shares the parent's tool_use id, so a sub-agent read from the transcript and the same one
      // read here are one entry.
      id: typeof meta.toolUseId === 'string' && meta.toolUseId ? meta.toolUseId : `agent-${item.agentId}`,
      agentId: item.agentId,
      name: `Sub-Agent: ${description}`,
      subagentType: meta.agentType || 'general',
      state,
      tool: finished ? 'Completed' : stale ? 'ไม่ได้เขียนต่อ' : tail && tail.tool ? tail.tool : 'กำลังเริ่มงาน',
      startedAt: new Date(startedMs).toISOString(),
      completedAt: finished ? new Date(item.metaStat.mtimeMs).toISOString() : null,
      lastActivityAt: new Date(lastWriteMs).toISOString(),
      branch: typeof meta.worktreeBranch === 'string' ? meta.worktreeBranch : null,
      model: typeof meta.model === 'string' ? meta.model : null,
    });
  }

  out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return out;
}

function clearSubAgentCache() {
  tailCache.clear();
}

module.exports = {
  readSubAgents,
  subAgentsSignature,
  subAgentsDirFor,
  isAsyncAgentLaunch,
  clearSubAgentCache,
  STALE_MS,
};
