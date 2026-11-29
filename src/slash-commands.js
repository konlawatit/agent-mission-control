/**
 * What the dashboard's "/" menu offers a room: Claude Code's built-in commands, the commands and
 * skills in ~/.claude and in the room's project, and those of installed plugins.
 *
 * Each command belongs to one group, and the group is what the menu colours by:
 *   session  change or leave the conversation        settings  change how Claude Code behaves
 *   info     show something, change nothing          prompt    built-ins that start a turn
 *   custom   the person's own commands and skills    plugin    commands and skills of a plugin
 * `prompt` is the only group that starts a turn, so it is the one LOCAL_COMMANDS
 * (transcript-parser) leaves out; test/slash-commands.test.js holds the two together.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Menu order. `label` is the tag shown beside each command. */
const GROUPS = Object.freeze({
  session: { label: 'เซสชัน' },
  settings: { label: 'ตั้งค่า' },
  info: { label: 'ข้อมูล' },
  prompt: { label: 'สั่งให้ Claude ทำ' },
  custom: { label: 'ของคุณ' },
  plugin: { label: 'ปลั๊กอิน' },
});

const c = (group, name, description) => ({ name, description, group, source: 'built-in' });
const BUILTIN_COMMANDS = Object.freeze([
  c('session', 'clear', 'ล้างบทสนทนาแล้วเริ่มใหม่'),
  c('session', 'compact', 'ย่อบทสนทนาเพื่อประหยัด context'),
  c('session', 'resume', 'กลับไปเปิดเซสชันเดิม'),
  c('session', 'rewind', 'ย้อนบทสนทนาหรือโค้ดกลับไปจุดก่อนหน้า'),
  c('session', 'rename', 'ตั้งชื่อเซสชันนี้'),
  c('session', 'export', 'ส่งออกบทสนทนาเป็นไฟล์'),
  c('session', 'copy', 'คัดลอกคำตอบล่าสุดของ Claude'),
  c('session', 'add-dir', 'เพิ่มโฟลเดอร์ให้ Claude เข้าถึง'),
  c('session', 'exit', 'ออกจาก Claude Code'),
  c('settings', 'model', 'เลือกโมเดล'),
  c('settings', 'effort', 'ปรับระดับการคิด (effort)'),
  c('settings', 'fast', 'เปิด/ปิดโหมด fast'),
  c('settings', 'plan', 'เข้าโหมดวางแผน'),
  c('settings', 'permissions', 'จัดการสิทธิ์ของเครื่องมือ'),
  c('settings', 'config', 'เปิดหน้าตั้งค่า'),
  c('settings', 'theme', 'เปลี่ยนธีมสี'),
  c('settings', 'output-style', 'เลือกรูปแบบการตอบ'),
  c('settings', 'vim', 'เปิด/ปิดโหมด vim ในช่องพิมพ์'),
  c('settings', 'hooks', 'ดู hooks ที่ตั้งไว้'),
  c('settings', 'mcp', 'จัดการ MCP server'),
  c('settings', 'agents', 'จัดการ sub-agents'),
  c('settings', 'skills', 'ดู skills ที่มี'),
  c('settings', 'plugin', 'จัดการปลั๊กอิน'),
  c('settings', 'memory', 'แก้ไฟล์ memory (CLAUDE.md)'),
  c('settings', 'ide', 'เชื่อมต่อ IDE'),
  c('settings', 'login', 'ล็อกอินบัญชี'),
  c('settings', 'logout', 'ล็อกเอาต์'),
  c('info', 'help', 'ดูวิธีใช้และรายการคำสั่ง'),
  c('info', 'usage', 'ดูการใช้งานตามแพลน (5 ชม. / สัปดาห์)'),
  c('info', 'cost', 'ดูค่าใช้จ่ายของเซสชันนี้'),
  c('info', 'context', 'ดูว่าใช้ context ไปเท่าไร'),
  c('info', 'status', 'ดูสถานะเวอร์ชัน โมเดล และบัญชี'),
  c('info', 'doctor', 'ตรวจการติดตั้ง Claude Code'),
  c('info', 'stats', 'ดูสถิติการใช้งาน'),
  c('info', 'todos', 'ดูรายการ todo ที่ Claude จดไว้'),
  c('info', 'tasks', 'ดูงานที่รันอยู่เบื้องหลัง'),
  c('info', 'release-notes', 'ดู release notes'),
  c('info', 'feedback', 'ส่ง feedback ถึง Anthropic'),
  c('prompt', 'init', 'สร้างไฟล์ CLAUDE.md ให้โปรเจกต์'),
  c('prompt', 'review', 'ให้ Claude รีวิว pull request'),
  c('prompt', 'security-review', 'ตรวจความปลอดภัยของการเปลี่ยนแปลง'),
  c('prompt', 'pr-comments', 'ดึงคอมเมนต์ของ pull request มาอ่าน'),
]);

const MAX_DESCRIPTION = 140;
const CACHE_MS = 15000;

/** The `---` block at the top of a command or skill file: name, description, user-invocable. */
function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || '').replace(/^﻿/, ''));
  if (!m) return {};
  const out = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const folded = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) folded.push(lines[++i].trim());
      value = folded.join(' ');
    } else {
      value = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
    }
    out[kv[1]] = value;
  }
  return out;
}

function clip(text) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > MAX_DESCRIPTION ? `${one.slice(0, MAX_DESCRIPTION - 1)}…` : one;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Commands (`dir/*.md`) and skills (`dir/<name>/SKILL.md`) under one `.claude`-style root. */
function scanRoot(root, { group, source, prefix = '' }) {
  const found = [];
  const add = (fallbackName, text) => {
    if (text === null) return;
    const fm = parseFrontmatter(text);
    if (/^false$/i.test(fm['user-invocable'] || '')) return;
    const name = `${prefix}${fm.name || fallbackName}`;
    found.push({ name, description: clip(fm.description), group, source });
  };
  for (const e of listDir(path.join(root, 'commands'))) {
    if (e.isFile() && e.name.endsWith('.md')) add(e.name.slice(0, -3), readText(path.join(root, 'commands', e.name)));
  }
  for (const e of listDir(path.join(root, 'skills'))) {
    if (e.isDirectory() || e.isSymbolicLink()) add(e.name, readText(path.join(root, 'skills', e.name, 'SKILL.md')));
  }
  return found;
}

const sameFolder = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();

/** The install folders of plugins that apply to `cwd` (user-wide ones, and ones for this project). */
function pluginRoots(home, cwd) {
  const raw = readText(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
  let plugins = {};
  try {
    plugins = (raw && JSON.parse(raw).plugins) || {};
  } catch {
    return [];
  }
  const roots = [];
  for (const [key, installs] of Object.entries(plugins)) {
    const plugin = key.split('@')[0];
    for (const i of Array.isArray(installs) ? installs : []) {
      if (!i || !i.installPath) continue;
      if (i.scope !== 'user' && !(i.projectPath && cwd && sameFolder(i.projectPath, cwd))) continue;
      roots.push({ plugin, root: i.installPath });
    }
  }
  return roots;
}

/**
 * Every command the room can run, in menu order. A project command beats a user command of the
 * same name, and a built-in is never shadowed.
 */
function listSlashCommands(cwd, { home = os.homedir() } = {}) {
  const byName = new Map(BUILTIN_COMMANDS.map((b) => [b.name, b]));
  const take = (list) => {
    for (const cmd of list) if (!byName.has(cmd.name) || byName.get(cmd.name).source !== 'built-in') byName.set(cmd.name, cmd);
  };
  for (const { plugin, root } of pluginRoots(home, cwd)) take(scanRoot(root, { group: 'plugin', source: plugin, prefix: `${plugin}:` }));
  take(scanRoot(path.join(home, '.claude'), { group: 'custom', source: 'user' }));
  if (cwd) take(scanRoot(path.join(cwd, '.claude'), { group: 'custom', source: 'project' }));

  const order = Object.keys(GROUPS);
  const builtinIndex = new Map(BUILTIN_COMMANDS.map((b, i) => [b.name, i]));
  return [...byName.values()].sort(
    (a, b) =>
      order.indexOf(a.group) - order.indexOf(b.group) ||
      (builtinIndex.get(a.name) ?? 0) - (builtinIndex.get(b.name) ?? 0) ||
      a.name.localeCompare(b.name)
  );
}

const cache = new Map(); // folder -> { at, list }
/** listSlashCommands, kept for a few seconds: the menu asks on the first "/" of a room. */
function cachedSlashCommands(cwd, now = Date.now()) {
  const key = String(cwd || '');
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.list;
  const list = listSlashCommands(cwd);
  cache.set(key, { at: now, list });
  return list;
}

module.exports = { GROUPS, BUILTIN_COMMANDS, listSlashCommands, cachedSlashCommands };
