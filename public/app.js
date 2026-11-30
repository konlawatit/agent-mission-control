'use strict';

/* =========================================================================
 * Agent Mission Control — dashboard
 * Inbox (rail grouped by attention) + Focus (selected room) + Inspector
 * (Files / Agents / History / Usage panels that open on demand).
 *
 * Security: every value from sessions, transcripts or terminals is escaped
 * before it reaches innerHTML, and actions only run through the `data-act`
 * delegation below (no inline handlers carry data).
 * ========================================================================= */

const AMC_TOKEN = (document.querySelector('meta[name="amc-token"]') || {}).content || '';

let appState = {
  stages: [],
  metrics: {},
  usageGuard: null,
  projects: [],
  categories: [],
  sessions: [],
  hooks: null, // unknown until the first snapshot; avoids flashing the "install hooks" notice
};

const ui = {
  selectedId: null,
  lifecycle: 'live', // 'live' | 'history'
  filter: 'all', // 'all' | 'attn' (sidebar "รอคุณ")
  view: 'focus', // 'focus' | 'grid' | 'search' | 'automation' | 'gora'
  theme: 'auto', // 'auto' | 'light' | 'dark'
  panel: null, // null | 'files' | 'agents' | 'history' | 'usage'
  search: '',
  project: 'ALL',
  category: 'ALL',
  pinnedOnly: false,
  mdMode: true,
  fontSize: 13.5,
  expanded: false,
  headless: false,
  connected: true,
  modalId: null, // the room open in a modal over the overview (never saved)
};

const files = { sessionId: null, list: [], signature: '', loading: false, error: null };
const ide = { open: false, sessionId: null, path: null, mode: 'diff', detail: null, loading: false };
// Usage and context are read on request, never pushed live: a plan usage check in flight, and
// each room's last context reading ({ loading, data }) until the page reloads.
const usageCheck = { loading: false };
const ctxChecks = new Map();
const drafts = new Map();
const scrollState = new Map();
let mountedFocusId = null;
let popoverKind = null;

const STAGES = [
  { id: 'plan', label: 'Plan', icon: 'compass' },
  { id: 'code', label: 'Code', icon: 'code' },
  { id: 'verify', label: 'Verify', icon: 'shieldCheck' },
  { id: 'done', label: 'Done', icon: 'target' },
];

const MODELS = [
  { value: 'opus', id: 'claude-opus-5-5', family: 'opus', label: 'Opus 5.5', desc: 'งานยาก' },
  { value: 'sonnet', id: 'claude-sonnet-5-5', family: 'sonnet', label: 'Sonnet 5.5', desc: 'งานทั่วไป' },
  { value: 'haiku', id: 'claude-haiku-5-5', family: 'haiku', label: 'Haiku 5.5', desc: 'เร็ว ถูก' },
  { value: 'claude-fable-5-2', id: 'claude-fable-5-2', family: 'fable', label: 'Fable 5.2', desc: 'เก่งที่สุด' },
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/* ---------- Preferences (per viewer, best effort) ---------- */
const PREF_KEY = 'amc.ui.v3';
const PREF_KEYS = ['view', 'mdMode', 'fontSize', 'headless', 'lifecycle', 'filter', 'theme'];
try {
  const saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
  // Side panels are not restored: details open only when asked for, on every visit.
  for (const k of PREF_KEYS) {
    if (saved[k] !== undefined) ui[k] = saved[k];
  }
} catch {}
function savePrefs() {
  try {
    const out = {};
    for (const k of PREF_KEYS) out[k] = ui[k];
    localStorage.setItem(PREF_KEY, JSON.stringify(out));
  } catch {}
}

/** auto follows the OS; light/dark pin the theme on <html>. */
function applyTheme() {
  const root = document.documentElement;
  if (ui.theme === 'light' || ui.theme === 'dark') root.dataset.theme = ui.theme;
  else delete root.dataset.theme;
}
applyTheme();

/* ---------- Utilities ---------- */
const $ = (sel, root = document) => root.querySelector(sel);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function act(name, ...args) {
  return `data-act="${escapeHtml(name)}" data-args="${escapeHtml(JSON.stringify(args))}"`;
}

/** Runs a whitelisted action named by a `data-act` (or `data-change-act`) attribute. */
function runAction(el, attr, extraArgs) {
  const name = el.getAttribute(attr);
  const fn = Object.prototype.hasOwnProperty.call(Actions, name) ? Actions[name] : null;
  if (typeof fn !== 'function') return;
  if (extraArgs) return fn(...extraArgs);
  let args = [];
  try {
    args = JSON.parse(el.getAttribute('data-args') || '[]');
  } catch {
    return;
  }
  // Popover openers also need their anchor element.
  if (/^open(Model|More|Filters)$/.test(name)) return fn(args[0], el);
  return fn(...args);
}

/** Replaces innerHTML only when the markup changed, so focus and hover survive live updates. */
function setHTML(el, html) {
  if (!el) return;
  if (el.__html !== html) {
    el.innerHTML = html;
    el.__html = html;
  }
}

function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(num >= 1e7 ? 1 : 2)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(num >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(num));
}

function relTime(iso) {
  if (!iso) return '';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 30) return 'now';
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function clock(iso) {
  if (!iso) return '-';
  return new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
}

/** How long ago, as Thai copy after `lead`: "เช็คเมื่อสักครู่", "เช็ค 5m ที่แล้ว". */
function agoText(iso, lead = '') {
  const rel = relTime(iso);
  return rel === 'now' ? `${lead}เมื่อสักครู่` : `${lead ? `${lead} ` : ''}${rel} ที่แล้ว`;
}

/** A reset time: the clock today, "พรุ่งนี้ 03:29" tomorrow, else the date as well. */
function resetLabel(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
  const day = (offset) => {
    const x = new Date();
    x.setDate(x.getDate() + offset);
    return x.toDateString();
  };
  if (d.toDateString() === day(0)) return time;
  if (d.toDateString() === day(1)) return `พรุ่งนี้ ${time}`;
  return `${d.toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

function until(iso) {
  if (!iso) return '';
  const min = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (min <= 0) return 'อีกไม่นาน';
  if (min < 60) return `อีก ${min} นาที`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `อีก ${h} ชม. ${m} นาที` : `อีก ${h} ชม.`;
}

function plainText(md) {
  return String(md || '')
    .replace(/`+/g, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function modelFamily(model) {
  const m = String(model || '').toLowerCase();
  return ['fable', 'mythos', 'opus', 'sonnet', 'haiku'].find((f) => m.includes(f)) || null;
}

function modelLabel(model) {
  const m = String(model || '').toLowerCase();
  const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);
  let r = m.match(/claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/);
  if (r) return `${cap(r[1])} ${r[2]}${r[3] && r[3].length <= 2 ? `.${r[3]}` : ''}`;
  r = m.match(/claude-(\d)-(\d)-(opus|sonnet|haiku)/);
  if (r) return `${cap(r[3])} ${r[1]}.${r[2]}`;
  const fam = modelFamily(m);
  if (fam) {
    const known = MODELS.find((x) => x.family === fam);
    return known ? known.label : cap(fam);
  }
  return m ? cap(m) : 'Model';
}

/** The room's effort level when it is known; '' until the server has one. */
function knownEffort(s) {
  const e = String((s && s.effort) || '').toLowerCase();
  return EFFORTS.includes(e) ? e : '';
}

/* ---------- Icons (authored, 24 grid, 1.75 stroke) ---------- */
const ICON_PATHS = {
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  sword: '<path d="M19.5 4.5h-3.8L6.8 13.4l3.8 3.8 8.9-8.9z"/><path d="M5 15.2l3.8 3.8"/><path d="M6.9 17.1 4.5 19.5"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  rows: '<rect x="4" y="4" width="6" height="16" rx="1.5"/><path d="M14 6.5h6M14 12h6M14 17.5h6"/>',
  refresh: '<path d="M19.5 10.5A7.5 7.5 0 0 0 6 7.2L4.5 8.7"/><path d="M4.5 4.5v4.2h4.2"/><path d="M4.5 13.5A7.5 7.5 0 0 0 18 16.8l1.5-1.5"/><path d="M19.5 19.5v-4.2h-4.2"/>',
  plug: '<path d="M9 3v4.5M15 3v4.5"/><path d="M6.5 7.5h11v3.5a5.5 5.5 0 0 1-11 0z"/><path d="M12 16.5V21"/>',
  branch: '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="7.5" r="2"/><path d="M6.5 7.5v9"/><path d="M17.5 9.5v.5a5 5 0 0 1-5 5H9"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2h7.2a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  file: '<path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z"/><path d="M14 3.5V8h4.5"/>',
  fileDiff: '<path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z"/><path d="M14 3.5V8h4.5"/><path d="M12 10.5v5M9.5 13h5M9.5 17.5h5"/>',
  agents: '<circle cx="12" cy="5.5" r="2.2"/><circle cx="5.5" cy="18" r="2.2"/><circle cx="18.5" cy="18" r="2.2"/><path d="M12 7.7v3.8M12 11.5 7 16M12 11.5l5 4.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  gauge: '<path d="M4.6 17.5a8.5 8.5 0 1 1 14.8 0"/><path d="m12 13.5 3.8-4.3"/><circle cx="12" cy="14" r="1.4"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  paperclip: '<path d="M19.5 11.2 12 18.7a4.6 4.6 0 0 1-6.5-6.5l7.8-7.8a3.1 3.1 0 0 1 4.4 4.4l-7.8 7.8a1.55 1.55 0 0 1-2.2-2.2l7.1-7.1"/>',
  chevronDown: '<path d="m7 10 5 5 5-5"/>',
  more: '<circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
  pin: '<path d="M9 4h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 14v6.5"/>',
  edit: '<path d="M4.5 19.5h3.8L19 8.8a2.1 2.1 0 0 0-3-3L5.3 16.5z"/><path d="m14.5 7.3 3 3"/>',
  play: '<path d="M8 5.5v13l10-6.5z"/>',
  archive: '<rect x="3.5" y="4.5" width="17" height="4" rx="1"/><path d="M5 8.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5"/><path d="M10 12.5h4"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.9 12.5h9.2L17.5 7"/>',
  editor: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 8.5h17"/><path d="m9.5 12-2.2 2.3 2.2 2.2M14.5 12l2.2 2.3-2.2 2.2"/>',
  send: '<path d="M5 12h13M12.5 6l6 6-6 6"/>',
  copy: '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>',
  expand: '<path d="M14.5 4.5h5v5M9.5 19.5h-5v-5M19.5 4.5l-6 6M4.5 19.5l6-6"/>',
  collapse: '<path d="M19.5 4.5l-5.5 5.5M14 5.5V10h4.5M4.5 19.5 10 14M10 18.5V14H5.5"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 3.3 20.7 12 12 20.7 3.3 12z"/><path d="M12 8.3v4.4"/><circle cx="12" cy="15.7" r="0.95" fill="currentColor" stroke="none"/>',
  pauseCircle: '<circle cx="12" cy="12" r="8.5"/><path d="M10 9v6M14 9v6"/>',
  checkCircle: '<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.2 2.4 2.4 4.7-5"/>',
  idle: '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/>',
  spinner: '<circle cx="12" cy="12" r="8" opacity="0.28"/><path class="spin" d="M12 4a8 8 0 0 1 8 8"/>',
  closed: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 12h7"/>',
  flask: '<path d="M9.5 3.5h5M10.5 3.5v5.2L5.7 17a2 2 0 0 0 1.7 3h9.2a2 2 0 0 0 1.7-3l-4.8-8.3V3.5"/><path d="M7.8 15h8.4"/>',
  summary: '<path d="M10.5 6.5h9M10.5 12h9M10.5 17.5h9"/><path d="m4 6.5 1.4 1.4L8 5.3M4 12l1.4 1.4L8 10.8M4 17.5l1.4 1.4L8 16.3"/>',
  cloud: '<path d="M7.5 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.3 1.7 3.7 3.7 0 0 1-.7 7.3z"/>',
  spark: '<path d="M12 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5z"/><path d="M18.5 16v4M16.5 18h4"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  code: '<path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5"/>',
  shieldCheck: '<path d="M12 3.5 19 6v5.5c0 4.2-3 7.5-7 9-4-1.5-7-4.8-7-9V6z"/><path d="m9 12 2.2 2.2 3.8-4"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.2"/><circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none"/>',
  flag: '<path d="M5.5 21V4"/><path d="M5.5 5c2.6-1.6 5 .4 7.3-.2S16.5 3.7 18.5 4.6v8.2c-2-.9-3.5-.3-5.7.3s-4.7-1.4-7.3.2"/>',
  text: '<path d="M5 6.5h14M5 12h14M5 17.5h9"/>',
  tokens: '<ellipse cx="12" cy="6.5" rx="7" ry="2.8"/><path d="M5 6.5v5c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-5"/><path d="M5 11.5v5c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-5"/>',
  layers: '<path d="m12 4 8.5 4.5L12 13 3.5 8.5z"/><path d="m3.5 12.5 8.5 4.5 8.5-4.5"/>',
  arrowUp: '<path d="M12 19V5.5M6.5 11 12 5.5l5.5 5.5"/>',
  arrowDown: '<path d="M12 5v13.5M6.5 13 12 18.5l5.5-5.5"/>',
  enter: '<path d="M19 5v6.5a3 3 0 0 1-3 3H6"/><path d="m10 10.5-4 4 4 4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.95" fill="currentColor" stroke="none"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>',
  moon: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>',
  contrast: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill="currentColor" stroke="none"/>',
};

function icon(name, size = 16, extra = '') {
  const paths = ICON_PATHS[name] || '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${paths}</svg>`;
}

/* ---------- Room status ---------- */
function roomState(s) {
  if (s.lifecycle === 'history') return { key: 'closed', cls: '', glyph: 'closed', label: 'ปิดแล้ว' };
  // A permission prompt still needs the human during a hold: approving it lets the step finish.
  if (s.status === 'needs_input') return { key: 'attn', cls: 's-attn', glyph: 'alert', label: 'รอคุณ' };
  if ((s.quotaHold && s.status !== 'working') || s.status === 'paused_quota') {
    return { key: 'hold', cls: 's-hold', glyph: 'pauseCircle', label: 'พักรอ usage reset' };
  }
  if (s.status === 'working') return { key: 'work', cls: 's-work', glyph: 'spinner', label: 'กำลังทำงาน' };
  if (s.status === 'done') return { key: 'done', cls: 's-done', glyph: 'checkCircle', label: 'เสร็จแล้ว' };
  return { key: 'idle', cls: '', glyph: 'idle', label: 'ว่าง' };
}

function stageIndex(s) {
  return Math.max(0, Math.min(3, Number(s.stageIndex || 0)));
}

// A stage is "now" only while a turn is in flight; an idle room has no current stage.
const ACTIVE_STATES = new Set(['attn', 'work', 'hold']);

function stageDotsHtml(s) {
  const idx = stageIndex(s);
  const finished = s.status === 'done' || s.lifecycle === 'history';
  const st = roomState(s);
  if (!finished && !ACTIVE_STATES.has(st.key)) return '';
  return `<span class="dots ${st.key === 'attn' ? 'is-attn' : ''}" aria-hidden="true">${STAGES.map((_, i) => {
    const cls = finished || i < idx ? 'on' : i === idx ? 'now' : '';
    return `<i class="${cls}"></i>`;
  }).join('')}</span>`;
}

/* ---------- File paths in chat: rules (pure; test/chat-file-links.test.js runs this block in node) ---------- */
/**
 * Claude says where things are: "C:\...\shots\1-board.png", "src/server.js:946",
 * "public/app.js:4120:7". Those are the lines a reader wants to click, so they become buttons
 * that open the file in VS Code (src/open-path.js decides whether the path may open at all).
 *
 * The rules below would rather miss a path than eat a sentence. A name needs a folder separator
 * or a drive letter, so "Next.js" stays a word; an extension starts with a letter, so "1.2.3"
 * stays a version; a stray colon, a space, an address like "example.com/a.js", and anything a
 * URL or a code fence already claimed are all left alone.
 */

// What a path may hold in running text. "&<>\"'" are HTML entities by the time this runs, and
// ?*|;,=(){}[] end a path in prose far more often than they belong to one.
const PATH_TOKEN_RE = /[^\s&<>"'`?*|;,=()[\]{}]+/g;
// Entities and the \u0000N\u0000 slots holding finished HTML are walls: no path spans one.
const PATH_SKIP_RE = /&(?:[a-z]+|#\d+|#x[0-9a-f]+);|\u0000\d+\u0000/gi;
const LINE_SUFFIX_RE = /:(\d{1,7})(?::(\d{1,7}))?$/;
const HASH_LINE_RE = /#L(\d{1,7})(?:-L?\d{1,7})?$/i;
const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const FILE_EXT_RE = /\.[A-Za-z][A-Za-z0-9_+-]{0,9}$/;
// "example.com/a.js" and "cdn.jsdelivr.net/npm/x.js" are addresses, not files on this machine.
const HOSTISH_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/;
const PATH_MAX = 400;

/** Whether `p` reads as a path to a file. `lined` means a ":946" or "#L946" followed it. */
function isFilePath(p, lined) {
  if (!p || p.length > PATH_MAX) return false;
  if (/[&<>"'`\u0000\n\r\t]/.test(p)) return false; // an entity, a held slot: never a file name
  if (URL_SCHEME_RE.test(p)) return false;
  if (/^[\\/]{2}/.test(p)) return false; // UNC and device paths never open
  const win = WIN_ABS_RE.test(p);
  if (!win && p.includes(':')) return false; // a lone colon is punctuation
  if (!win && /\s/.test(p)) return false; // "git diff -- src/a.js" is a command, not a path
  const segs = p.split(/[\\/]/);
  if (!win && segs.length < 2 && !lined) return false; // "app.js" alone is a word as often as a file
  const base = segs[segs.length - 1];
  if (!base || !FILE_EXT_RE.test(base)) return false;
  return win || p.startsWith('/') || segs.length < 2 || !HOSTISH_RE.test(segs[0]);
}

/**
 * The file a chunk of text names, or null. `head` and `tail` are the prose punctuation trimmed
 * off it, and `text` is what stays clickable, so head + text + tail is the original again.
 */
function parseFileRef(token) {
  const raw = token == null ? '' : String(token);
  if (!raw || raw.length > PATH_MAX) return null;
  const head = (/^\.{3,}/.exec(raw) || [''])[0]; // "...src/a.js": an ellipsis, then a path
  const body = raw.slice(head.length).replace(/[.:!?]+$/, '');
  const tail = raw.slice(head.length + body.length);
  if (!body) return null;
  const tries = [];
  const hash = HASH_LINE_RE.exec(body);
  if (hash) tries.push({ path: body.slice(0, hash.index), line: Number(hash[1]), col: 0 });
  const colon = LINE_SUFFIX_RE.exec(body);
  if (colon) tries.push({ path: body.slice(0, colon.index), line: Number(colon[1]), col: Number(colon[2] || 0) });
  tries.push({ path: body, line: 0, col: 0 });
  for (const t of tries) {
    if (isFilePath(t.path, t.line > 0)) return { head, text: body, tail, path: t.path, line: t.line, col: t.col };
  }
  return null;
}

/** The same, but only where the dashboard could actually open it. */
function fileRefFor(token, ctx) {
  if (!ctx) return null; // no room context: this text is a summary or a card, not a room's chat
  const ref = parseFileRef(token);
  if (!ref) return null;
  const absolute = WIN_ABS_RE.test(ref.path) || ref.path.startsWith('/');
  // A relative path means nothing without the folder it is relative to.
  return absolute || ctx.sessionId ? ref : null;
}

function fileRefButton(ref, ctx, inner) {
  const where = ref.line ? `${ref.path}:${ref.line}` : ref.path;
  return `<button type="button" class="md-path" ${act('openInVsCode', ctx.sessionId || null, ref.path, ref.line || 1, ref.col || 1)} title="เปิด ${escapeHtml(where)} ใน VS Code">${inner}</button>`;
}

function linkPlainChunk(chunk, ctx) {
  if (!chunk) return chunk;
  return chunk.replace(PATH_TOKEN_RE, (token) => {
    const ref = fileRefFor(token, ctx);
    return ref ? ref.head + fileRefButton(ref, ctx, ref.text) + ref.tail : token;
  });
}

/** Turns every path in already-escaped text into a button, stepping over entities and slots. */
function linkFilePaths(escaped, ctx) {
  if (!ctx) return escaped;
  let out = '';
  let last = 0;
  let m;
  PATH_SKIP_RE.lastIndex = 0;
  while ((m = PATH_SKIP_RE.exec(escaped))) {
    out += linkPlainChunk(escaped.slice(last, m.index), ctx) + m[0];
    last = m.index + m[0].length;
  }
  return out + linkPlainChunk(escaped.slice(last), ctx);
}

/* ---------- Markdown (escape first, then format) ---------- */
function formatInline(escaped, ctx = null) {
  const held = [];
  const hold = (html) => {
    held.push(html);
    return `\u0000${held.length - 1}\u0000`;
  };
  let out = escaped.replace(/`([^`]+)`/g, (_, c) => {
    const code = `<code class="md-inline-code">${c}</code>`;
    // A whole code span that is nothing but a path is how Claude writes most of them, and the
    // only place a name with a space in it can be told apart from a sentence.
    const ref = fileRefFor(String(c).trim(), ctx);
    return hold(ref && !ref.head && !ref.tail ? fileRefButton(ref, ctx, code) : code);
  });
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong class="md-bold"><em>$1</em></strong>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong class="md-bold">$1</strong>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    hold(`<a class="md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
  );
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s)<]+)/g, (_, before, url) =>
    before + hold(`<a class="md-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
  );
  // [server.js](src/server.js#L10): a link to this machine, not to the web.
  out = out.replace(/\[([^\]]+)\]\(([^\s)]+)\)/g, (whole, label, target) => {
    const ref = fileRefFor(target, ctx);
    return ref && !ref.head && !ref.tail ? hold(fileRefButton(ref, ctx, label)) : whole;
  });
  out = linkFilePaths(out, ctx);
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)] || '');
}

const USER_MARK = '🧑 คุณ:';
const QUEUED_MARK = '⏳ รอส่ง:';

/** Whether a line opens a new conversation entry (every transcript line starts with one of these). */
function isTurnStart(t) {
  return t.startsWith(USER_MARK) || t.startsWith(QUEUED_MARK) || t.startsWith('🤖 Claude:') || t.startsWith('⏹') || /^🔧\s*\[Tool:/.test(t);
}

/** A stored attachment's name without the time-and-random prefix the server gives it. */
function attachmentName(p) {
  const base = String(p).split(/[\\/]/).pop() || String(p);
  return base.replace(/^\d{8}-\d{6}-[0-9a-f]{6}-/, '') || base;
}

/**
 * One turn the person typed, as a single bubble: every line of it (line breaks and pasted code
 * kept), and the "ไฟล์แนบ (N):" list the composer appends shown as file chips inside the bubble.
 */
function userTurnHtml(lines, queued, ctx, sendNowHtml = '') {
  let body = lines;
  let files = [];
  const head = lines.findIndex((l) => /^ไฟล์แนบ \(\d+\):$/.test(l.trim()));
  if (head !== -1) {
    const rest = lines.slice(head + 1).map((l) => l.trim()).filter(Boolean);
    if (rest.length && rest.every((l) => l.startsWith('- '))) {
      files = rest.map((l) => l.slice(2).trim());
      body = lines.slice(0, head);
    }
  }
  const parts = [];
  let para = [];
  let code = null;
  const flushPara = () => {
    if (para.length) parts.push(`<p class="md-user-p">${para.join('<br />')}</p>`);
    para = [];
  };
  for (const line of body) {
    const t = line.trim();
    if (t.startsWith('```')) {
      if (code) {
        parts.push(`<pre class="md-user-code"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        code = null;
      } else {
        flushPara();
        code = [];
      }
      continue;
    }
    if (code) code.push(line);
    else if (!t) flushPara();
    else para.push(formatInline(escapeHtml(t), ctx));
  }
  if (code) parts.push(`<pre class="md-user-code"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  flushPara();
  if (files.length) {
    parts.push(
      `<div class="md-user-files" role="list" aria-label="ไฟล์แนบ ${files.length} ไฟล์">${files
        .map((p) => `<span class="md-user-file" role="listitem" title="${escapeHtml(p)}">${icon('file', 13)}<span>${escapeHtml(attachmentName(p))}</span></span>`)
        .join('')}</div>`
    );
  }
  const note = queued
    ? `<div class="md-queued-foot"><span class="md-queued-note">อยู่ในคิว จะส่งเมื่อ Claude ทำรอบนี้เสร็จ</span>${sendNowHtml}</div>`
    : '';
  return `<div class="md-user-turn${queued ? ' is-queued' : ''}">${parts.join('')}${note}</div>`;
}

/**
 * The button on the last waiting message: Claude Code's own "send queued messages now"
 * (Ctrl+X Ctrl+S), which delivers everything in the queue, not one message, so the label counts
 * them. It needs a terminal the dashboard can press keys in.
 */
function sendNowButtonHtml(s, count) {
  const label = queuedSendLabel(s, count);
  if (!label) return '';
  const title =
    'สั่ง Claude Code ให้รับข้อความในคิวทันที (Ctrl+X Ctrl+S) · ถ้ารอบนี้กำลังรันคำสั่งหรือ sub-agent อยู่ งานนั้นจะย้ายไปทำเบื้องหลังต่อ ถ้ากำลังพิมพ์คำตอบอยู่ รอบนี้จะถูกตัดจบ';
  return `<button class="btn btn-sm md-queued-send" ${act('sendQueuedNow', s.id)} title="${escapeHtml(title)}">${icon('send', 13)}${escapeHtml(label)}</button>`;
}

/**
 * `ctx` is where the text came from: `sessionId` makes a file path in it clickable, and `room`
 * (the room itself) puts the "send it now" button on a message still waiting in the queue.
 */
function renderMarkdown(raw, ctx = null) {
  if (!raw) return '';
  const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
  // Claude replies (and any text before the first marker) become cards; user turns become bubbles.
  const top = [];
  let group = null;
  const push = (html) => {
    if (!group) group = [];
    group.push(html);
  };
  const closeGroup = () => {
    if (group && group.length) top.push(`<div class="md-claude">${group.join('')}</div>`);
    group = null;
  };
  // A user turn runs until the next entry: all of its lines belong in the bubble.
  let user = null;
  // Where the last waiting message landed, so the "send it now" button goes on that one: the
  // key sends the whole queue, so one button on the newest message says it once.
  let lastQueued = null;
  let queuedCount = 0;
  const flushUser = () => {
    if (user) {
      if (user.queued) {
        queuedCount += 1;
        lastQueued = { index: top.length, lines: user.lines };
      }
      top.push(userTurnHtml(user.lines, user.queued, ctx));
    }
    user = null;
  };
  let fence = false;
  let lang = '';
  let code = [];
  let table = [];

  const flushTable = () => {
    if (!table.length) return;
    if (table.length === 1) {
      push(`<p class="md-p">${formatInline(escapeHtml(table[0]), ctx)}</p>`);
      table = [];
      return;
    }
    let html = '<table class="md-table">';
    table.forEach((row, r) => {
      const cells = row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (r === 1 && cells.every((c) => /^[:\-]+$/.test(c))) return;
      const tag = r === 0 ? 'th' : 'td';
      html += `<tr>${cells.map((c) => `<${tag}>${formatInline(escapeHtml(c), ctx)}</${tag}>`).join('')}</tr>`;
    });
    push(`${html}</table>`);
    table = [];
  };

  for (const line of lines) {
    const t = line.trim();
    if (user) {
      if (!isTurnStart(t)) {
        user.lines.push(line);
        continue;
      }
      flushUser();
    }
    if (t.startsWith('```')) {
      flushTable();
      if (!fence) {
        fence = true;
        lang = t.slice(3).trim();
        code = [];
      } else {
        push(
          `<div class="md-code-block">${lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : ''}<pre><code>${escapeHtml(code.join('\n'))}</code></pre></div>`
        );
        fence = false;
      }
      continue;
    }
    if (fence) {
      code.push(line);
      continue;
    }
    if (/^\|.+\|$/.test(t)) {
      table.push(t);
      continue;
    }
    flushTable();
    if (!t) continue;

    if (t.startsWith(USER_MARK) || t.startsWith(QUEUED_MARK)) {
      closeGroup();
      const queued = t.startsWith(QUEUED_MARK);
      user = { queued, lines: [t.slice((queued ? QUEUED_MARK : USER_MARK).length).trim()] };
      continue;
    }
    if (t.startsWith('🤖 Claude:')) {
      const rest = t.slice('🤖 Claude:'.length).trim();
      closeGroup();
      push(`<div class="md-claude-turn">${icon('spark', 14)} Claude</div>`);
      if (rest) push(`<p class="md-p">${formatInline(escapeHtml(rest), ctx)}</p>`);
      continue;
    }
    if (t.startsWith('⏹')) {
      closeGroup();
      top.push(`<div class="md-stop">${escapeHtml(t)}</div>`);
      continue;
    }
    const tool = t.match(/^🔧\s*\[Tool:\s*([^\]]+)\]\s*(.*)$/);
    if (tool) {
      push(
        `<div class="md-tool-line">${icon('terminal', 13)}<b>${escapeHtml(tool[1])}</b><span>${linkFilePaths(escapeHtml(tool[2]), ctx)}</span></div>`
      );
      continue;
    }
    if (/^([-*_]{3,}|[─━═]{6,})$/.test(t)) {
      push('<hr class="md-hr" />');
      continue;
    }
    const h = t.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      push(`<div class="md-h${Math.min(3, h[1].length)}">${formatInline(escapeHtml(h[2]), ctx)}</div>`);
      continue;
    }
    const ul = line.match(/^(\s*)([-*•·])\s+(.+)$/);
    if (ul) {
      const indent = Math.min(48, Math.floor(ul[1].length / 2) * 14);
      push(
        `<div class="md-li" style="margin-left:${indent}px"><span class="md-li-bullet">•</span><div>${formatInline(escapeHtml(ul[3]), ctx)}</div></div>`
      );
      continue;
    }
    const ol = line.match(/^(\s*)([❯>]?\s*\d+[.)])\s+(.+)$/);
    if (ol) {
      const indent = Math.min(48, Math.floor(ol[1].length / 2) * 14);
      push(
        `<div class="md-li" style="margin-left:${indent}px"><span class="md-li-bullet">${escapeHtml(ol[2].trim())}</span><div>${formatInline(escapeHtml(ol[3]), ctx)}</div></div>`
      );
      continue;
    }
    if (t.startsWith('> ')) {
      push(`<div class="md-quote">${formatInline(escapeHtml(t.slice(2)), ctx)}</div>`);
      continue;
    }
    push(`<p class="md-p">${formatInline(escapeHtml(line), ctx)}</p>`);
  }
  flushUser();
  flushTable();
  if (fence && code.length) {
    push(`<div class="md-code-block"><pre><code>${escapeHtml(code.join('\n'))}</code></pre></div>`);
  }
  closeGroup();
  if (ctx && ctx.room && lastQueued) {
    const button = sendNowButtonHtml(ctx.room, queuedCount);
    if (button) top[lastQueued.index] = userTurnHtml(lastQueued.lines, true, ctx, button);
  }
  return top.join('');
}

/* ---------- API ---------- */
function apiFetch(url, init = {}) {
  return fetch(url, { ...init, headers: { ...(init.headers || {}), 'X-AMC-Token': AMC_TOKEN } });
}

async function postJson(url, body) {
  try {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let data = {};
    try {
      data = await res.json();
    } catch {}
    return { ok: res.ok && data.ok !== false, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { error: err.message } };
  }
}

/* ---------- Toast ---------- */
let toastTimer = null;
function toast(message, tone = 'ok') {
  const el = $('#toast');
  if (!el) return;
  const ic = tone === 'err' ? 'alert' : tone === 'warn' ? 'info' : 'check';
  el.className = `toast is-${tone}`;
  el.innerHTML = `${icon(ic, 16)}<span>${escapeHtml(message)}</span>`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, tone === 'err' ? 6000 : 3800);
}

/* ---------- Confirm ---------- */
// The page's own confirm, in place of window.confirm: once Chrome's "prevent this page from
// creating additional dialogs" is ticked, window.confirm returns false at once and the action
// silently does nothing. Resolves true only for the confirm button; Esc, the backdrop and
// ยกเลิก resolve false. Focus starts on the safe button.
let confirmResolve = null;

function confirmDialog({ title, body = '', confirmLabel = 'ยืนยัน', cancelLabel = 'ยกเลิก', danger = false }) {
  const dlg = $('#confirm-dialog');
  // A newer question replaces an unanswered one, which counts as cancelled.
  if (confirmResolve) confirmResolve(false);
  confirmResolve = null;
  if (dlg.open) dlg.close('cancel');
  $('#confirm-title').textContent = title;
  const desc = $('#confirm-desc');
  desc.textContent = body;
  desc.hidden = !body;
  const ok = $('#confirm-ok');
  ok.textContent = confirmLabel;
  ok.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  $('#confirm-cancel').textContent = cancelLabel;
  dlg.returnValue = '';
  return new Promise((resolve) => {
    confirmResolve = resolve;
    dlg.showModal();
    $('#confirm-cancel').focus();
  });
}

$('#confirm-dialog').addEventListener('close', (e) => {
  const dlg = e.currentTarget;
  if (dlg.open) return; // the close of a replaced question, arriving after the new one opened
  const resolve = confirmResolve;
  confirmResolve = null;
  if (resolve) resolve(dlg.returnValue === 'ok');
});
// A click on the backdrop lands on the <dialog> itself (its form fills the box): cancel.
$('#confirm-dialog').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close('cancel');
});

/** Server messages sometimes start with an emoji marker; the toast carries its own icon. */
function cleanMsg(msg) {
  return String(msg || '').replace(/^[\p{Extended_Pictographic}️\s]+/u, '');
}

/* ---------- Derived lists ---------- */
function selected() {
  return appState.sessions.find((s) => s.id === ui.selectedId) || null;
}

function matchesFilters(s) {
  if (ui.project !== 'ALL' && s.project !== ui.project) return false;
  if (ui.category !== 'ALL' && s.category !== ui.category) return false;
  if (ui.pinnedOnly && !s.pinned) return false;
  const q = ui.search.trim().toLowerCase();
  if (q) {
    const hay = [s.room, s.project, s.category, s.cwd, s.branch, s.goal, s.tldr]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function byPinnedThenAge(a, b) {
  if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
  return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
}

/** Where the user dragged the room to; rooms never placed come after, pinned then oldest first. */
function byManualOrder(a, b) {
  const ao = Number.isFinite(a.sortOrder) ? a.sortOrder : Infinity;
  const bo = Number.isFinite(b.sortOrder) ? b.sortOrder : Infinity;
  if (ao !== bo) return ao < bo ? -1 : 1;
  return byPinnedThenAge(a, b);
}

function manualOrderIds() {
  return appState.sessions.slice().sort(byManualOrder).map((s) => s.id);
}

/** Rail groups in reading order: who needs me first. */
function railGroups() {
  const visible = appState.sessions.filter(matchesFilters);
  if (ui.lifecycle === 'history') {
    const list = visible
      .filter((s) => s.lifecycle === 'history')
      .sort((a, b) => String(b.closedAt || b.updatedAt || '').localeCompare(String(a.closedAt || a.updatedAt || '')));
    return [{ key: 'history', label: 'ปิดแล้ว', items: list }];
  }
  const live = visible.filter((s) => s.lifecycle !== 'history');
  const groups = [
    { key: 'attn', label: 'รอคุณ', items: [] },
    { key: 'work', label: 'กำลังทำงาน', items: [] },
    { key: 'hold', label: 'พักรอ usage reset', items: [] },
    { key: 'rest', label: 'ว่าง / เสร็จแล้ว', items: [] },
  ];
  for (const s of live) {
    const k = roomState(s).key;
    const g = groups.find((x) => x.key === k) || groups[3];
    g.items.push(s);
  }
  groups.forEach((g) => g.items.sort(byManualOrder));
  const shown = ui.filter === 'attn' ? groups.filter((g) => g.key === 'attn') : groups;
  return shown.filter((g) => g.items.length);
}

function railOrder() {
  return railGroups().flatMap((g) => g.items);
}

function ensureSelection() {
  // The room open in the overview's modal stays selected, whatever the rail would show.
  const modal = modalRoom();
  if (modal) {
    ui.selectedId = modal.id;
    return;
  }
  const order = railOrder();
  if (!order.length) {
    ui.selectedId = null;
    return;
  }
  if (!order.some((s) => s.id === ui.selectedId)) ui.selectedId = order[0].id;
}

function currentNav() {
  if (ui.view === 'automation') return 'automation';
  if (ui.view === 'gora') return 'gora';
  if (ui.view === 'search') return 'search';
  if (ui.view === 'grid') return 'overview';
  if (ui.lifecycle === 'history') return 'history';
  return ui.filter === 'attn' ? 'attn' : 'live';
}

/* ---------- Sidebar ---------- */
function renderSidebar() {
  const dot = $('#conn-dot');
  if (dot) dot.classList.toggle('is-off', !ui.connected);
  const connLabel = $('#conn-label');
  if (connLabel) connLabel.textContent = ui.connected ? 'เชื่อมต่อแล้ว' : 'กำลังเชื่อมต่อใหม่';

  const newBtn = $('#new-btn');
  if (newBtn && !newBtn.__done) {
    newBtn.innerHTML = `${icon('plus', 17)}<span class="side-label">ห้องใหม่</span>`;
    newBtn.title = 'เปิดห้อง Agent ใหม่';
    newBtn.__done = true;
  }

  const live = appState.sessions.filter((s) => s.lifecycle !== 'history');
  const waiting = live.filter((s) => s.status === 'needs_input').length;
  const hist = appState.sessions.length - live.length;
  const nav = currentNav();
  const item = (key, ic, label, trail) => `
    <button class="nav-item" ${act('navigate', key)} ${nav === key ? 'aria-current="page"' : ''} title="${escapeHtml(label)}">
      ${icon(ic, 18)}<span class="label side-label">${escapeHtml(label)}</span>${trail}
    </button>`;
  setHTML(
    $('#side-nav'),
    item('live', 'rows', 'Live', `<span class="count">${live.length}</span>`) +
      item('attn', 'alert', 'รอคุณ', waiting ? `<span class="badge-attn">${waiting}</span>` : `<span class="count">0</span>`) +
      item('overview', 'grid', 'ภาพรวม', '') +
      item('history', 'clock', 'ประวัติ', `<span class="count">${hist}</span>`) +
      item('search', 'search', 'ค้นหา', '') +
      item('automation', 'bot', 'งานอัตโนมัติ', '') +
      item('gora', 'ticket', 'การ์ด Gora', '') +
      item('guild', 'sword', 'โลกกิลด์', '')
  );

  setHTML($('#side-usage'), usageCardHtml());

  const hooksOk = appState.hooks && appState.hooks.installed;
  const themeIcon = ui.theme === 'dark' ? 'moon' : ui.theme === 'light' ? 'sun' : 'contrast';
  const themeLabel = ui.theme === 'dark' ? 'ธีมมืด' : ui.theme === 'light' ? 'ธีมสว่าง' : 'ธีมตามระบบ';
  setHTML(
    $('#side-tools'),
    `<button class="icon-btn ${hooksOk ? '' : 'is-warn'}" ${act('installHooks')} aria-label="${hooksOk ? 'Claude hooks เชื่อมแล้ว' : 'ติดตั้ง Claude hooks'}" title="${hooksOk ? `Claude hooks เชื่อมแล้ว (${(appState.hooks.installedEvents || []).length} events)` : 'ยังไม่ได้ติดตั้ง Claude Code hooks คลิกเพื่อติดตั้ง'}">${icon('plug', 18)}</button>
     <button class="icon-btn" ${act('scanTerminals')} aria-label="สแกน terminal ทุก tab" title="สแกน terminal ทุก tab">${icon('refresh', 18)}</button>
     ${notifyToolHtml()}
     <button class="icon-btn" ${act('cycleTheme')} aria-label="${themeLabel}" title="${themeLabel} (คลิกเพื่อสลับ)">${icon(themeIcon, 18)}</button>`
  );
}

/** Meter colour by what is left (the Rising Meter Rule): amber below 25%, rose below the threshold. */
function remainingCls(remaining, threshold) {
  if (remaining === null || remaining === undefined) return '';
  return remaining < threshold ? 'is-low' : remaining < 25 ? 'is-mid' : '';
}

/**
 * The sidebar's usage card: the latest plan usage check (never fetched on its own), or
 * "ยังไม่ได้เช็ค". It opens the Usage panel, where the check runs.
 */
function usageCardHtml() {
  const u = appState.usageGuard;
  if (!u) return '';
  const threshold = Number(u.autoPauseThresholdPct || 8);
  const c = u.lastCheck;
  const busy = usageCheck.loading || u.checking;
  // Server-side: the latest check while its 5-hour window is current, or the simulated level.
  const remaining = typeof u.remainingPct === 'number' ? u.remainingPct : null;
  const cls = remainingCls(remaining, threshold);
  let value;
  let foot;
  let label;
  if (remaining !== null) {
    value = `${escapeHtml(remaining)}%<small>คงเหลือ</small>`;
    foot = `<span>${u.hold ? 'พักงานอยู่ · ' : ''}reset ${escapeHtml(resetLabel(u.resetAt))}</span><span>${
      busy ? 'กำลังเช็ค…' : u.source === 'simulated' ? 'ค่าจำลอง' : escapeHtml(agoText(c && c.checkedAt, 'เช็ค'))
    }</span>`;
    label = `Usage รอบ 5 ชม. คงเหลือ ${remaining}%`;
  } else {
    value = `—<small>${c ? (u.stale ? 'reset แล้ว' : 'อ่านไม่ได้') : 'ยังไม่ได้เช็ค'}</small>`;
    foot = `<span>${u.hold ? 'พักงานอยู่ · ' : ''}${busy ? 'กำลังเช็ค…' : c && u.stale ? 'เช็คใหม่เพื่อดูรอบปัจจุบัน' : 'กดเพื่อเช็ค'}</span>`;
    label = c && u.stale ? 'Usage: รอบที่เช็คไว้ reset แล้ว' : 'Usage: ยังไม่ได้เช็ค';
  }
  return `
    <button class="usage-card ${u.hold ? 'is-hold' : ''}" ${act('openPanel', 'usage')} aria-label="${escapeHtml(label)} เปิดแผง Usage" title="${escapeHtml(label)} · คลิกเพื่อเปิดแผง Usage และเช็คใหม่">
      <span class="usage-top">Usage 5 ชม.</span>
      <span class="usage-value">${value}</span>
      <span class="bar ${cls}" aria-hidden="true"><i style="width:${remaining ? Math.max(2, remaining) : 0}%"></i><span class="bar-mark" style="left:${threshold}%"></span></span>
      <span class="usage-foot">${foot}</span>
    </button>`;
}

function renderHoldBanner() {
  const el = $('#hold-banner');
  const u = appState.usageGuard;
  if (!u || !u.hold) {
    el.hidden = true;
    setHTML(el, '');
    return;
  }
  el.hidden = false;
  const pending = u.hold.pendingSteps ? ` · รอ ${u.hold.pendingSteps} ห้องทำ step ปัจจุบันให้จบ` : '';
  const level = typeof u.remainingPct === 'number' ? `usage เหลือ ${escapeHtml(u.remainingPct)}%` : 'usage ใกล้หมด';
  setHTML(
    el,
    `${icon('pauseCircle', 20)}
     <div><b>พักงานไว้ก่อน</b> ${level} บันทึก checkpoint แล้ว
       <div class="sub">ทำงานต่ออัตโนมัติ ${escapeHtml(clock(u.resetAt))} (${escapeHtml(until(u.resetAt))})${escapeHtml(pending)}</div>
     </div>
     <button class="btn btn-hold btn-sm" ${act('resumeNow')}>${icon('play', 14)}ทำต่อเลย</button>`
  );
}

/* ---------- Room list ---------- */
function renderList() {
  // A redraw mid-drag would drop the card being held; redraw once it is let go.
  if (drag.active) {
    drag.dirty = true;
    return;
  }
  const titles = { live: 'ห้องที่เปิดอยู่', attn: 'รอคุณ', history: 'ประวัติ', overview: 'ห้องที่เปิดอยู่' };
  const title = $('#list-title');
  if (title) title.textContent = titles[currentNav()];
  const fb = $('#filter-btn');
  if (fb) {
    if (!fb.__icon) {
      fb.innerHTML = icon('sliders', 18);
      fb.__icon = true;
    }
    fb.classList.toggle('is-active', ui.project !== 'ALL' || ui.category !== 'ALL' || ui.pinnedOnly);
  }

  const groups = railGroups();
  let html = '';
  if (!groups.length) {
    const filtered = ui.search || ui.project !== 'ALL' || ui.category !== 'ALL' || ui.pinnedOnly;
    html = `<div class="empty-list">${
      filtered
        ? 'ไม่พบห้องที่ตรงกับตัวกรอง'
        : ui.filter === 'attn' && ui.lifecycle !== 'history'
        ? 'ไม่มีห้องไหนรอคุณอยู่'
        : ui.lifecycle === 'history'
        ? 'ยังไม่มีห้องที่ปิดไป'
        : 'ยังไม่มีห้องที่เปิดอยู่<br />เปิด <span class="mono">claude</span> ใน terminal หรือกด ห้องใหม่'
    }</div>`;
  }
  for (const g of groups) {
    if (groups.length > 1 || g.key === 'history') {
      html += `<div class="group-head ${g.key === 'attn' ? 'is-attn' : ''}">${escapeHtml(g.label)} <span class="count">${g.items.length}</span></div>`;
    }
    const dragGroup = g.key !== 'history' && g.items.length > 1 ? g.key : '';
    html += g.items.map((s) => rcardHtml(s, s.id === ui.selectedId && ui.view === 'focus', dragGroup)).join('');
  }
  if (ui.lifecycle === 'history' && groups.length) {
    html += `<div style="padding:6px 4px"><button class="btn btn-ghost btn-sm" ${act('clearHistory')}>${icon('trash', 14)}ล้างประวัติที่ไม่ได้ปักหมุด</button></div>`;
  }
  setHTML($('#rail-list'), hooksNoticeHtml() + html);
}

/** Without hooks the server only sees terminal screens, so working/done can't be told apart. */
function hooksNoticeHtml() {
  if (!appState.hooks || appState.hooks.installed !== false || ui.lifecycle === 'history') return '';
  return `
    <div class="notice is-attn list-notice" role="status">${icon('plug', 18)}
      <div class="notice-text">
        <span>สถานะห้องยังไม่สด</span>
        <span class="notice-sub">ติดตั้ง hooks เพื่อให้รู้ว่าห้องไหนทำงานอยู่หรือเสร็จแล้ว</span>
      </div>
      <button class="btn btn-sm" ${act('installHooks')}>ติดตั้ง</button>
    </div>`;
}

const PILL_LABEL = { attn: 'รอคุณ', work: 'กำลังทำงาน', hold: 'พักรอ reset', done: 'เสร็จแล้ว', idle: 'ว่าง', closed: 'ปิดแล้ว' };

/** What the room is doing now, in one or two lines: its question if it asks, else its TL;DR. */
function roomSummaryHtml(s) {
  const st = roomState(s);
  if (st.key === 'attn') {
    const p = s.interactivePrompt;
    const q = p && p.question;
    const n = p && Array.isArray(p.questions) ? p.questions.length : 0;
    const lead = n > 1 ? `ถาม ${n} ข้อ: ` : 'ถาม: ';
    const text = q ? `${lead}${q}` : s.pendingAction ? `รอยืนยัน: ${s.pendingAction}` : s.tldr || s.goal;
    return `<span class="rc-sum is-ask">${escapeHtml(plainText(text))}</span>`;
  }
  const text = s.tldr || s.goal;
  return text ? `<span class="rc-sum">${formatInline(escapeHtml(text))}</span>` : '';
}

/** A room on a guild quest, in a few words, e.g. "Artificer · ขั้น 3/3 ทดสอบ · รอบ 2/3". */
function questChipText(q) {
  if (q.state === 'done') return 'เควสต์สำเร็จ';
  if (q.state === 'failed') return 'เควสต์ไม่ผ่าน';
  if (q.state === 'paused' || q.state === 'stalled') return 'เควสต์หยุดรอคุณ';
  if (q.state === 'stopped') return 'เควสต์หยุดแล้ว';
  const hero = String(q.heroName || '').split(' ').pop() || 'เควสต์';
  const phase = q.phase && q.phaseCount ? ` · ขั้น ${(q.phaseIndex || 0) + 1}/${q.phaseCount} ${q.phase.title || ''}` : '';
  const loop = q.maxLoops > 1 ? ` · รอบ ${q.loop || 1}/${q.maxLoops}` : '';
  return `${hero}${phase}${loop}`.trim();
}

const QUEST_TONE = { done: 'is-done', failed: 'is-attn', paused: 'is-attn', stalled: 'is-attn', stopped: 'is-off' };

/** The quest chip; in the room header it links to this hero in the guild. */
function questChipHtml(s, { link = false } = {}) {
  const q = s.quest;
  if (!q || typeof q !== 'object') return '';
  const tone = QUEST_TONE[q.state] || 'is-work';
  const title = [q.name && `เควสต์: ${q.name}`, q.goal, q.stateReason].filter(Boolean).join('\n');
  const inner = `${icon('sword', link ? 14 : 12)}<span class="clip">${escapeHtml(questChipText(q))}</span>`;
  return link
    ? `<a class="chip quest-chip ${tone}" href="/guild#hero=${encodeURIComponent(s.id)}" title="${escapeHtml(`${title}\nเปิดในโลกกิลด์`)}">${inner}</a>`
    : `<span class="quest-chip ${tone}" title="${escapeHtml(title)}">${inner}</span>`;
}

/** The Gora card this room holds and its step; in the room header it opens the card. */
function cardChipHtml(s, { link = false } = {}) {
  const c = s.card;
  if (!c || typeof c !== 'object' || !c.key) return '';
  const tone = { answered: 'is-done', failed: 'is-attn', running: '' }[c.state] ?? 'is-off';
  const title = `การ์ด Gora ${c.key}${c.summary ? `: ${c.summary}` : ''}`;
  const inner = `${icon('ticket', link ? 14 : 12)}<span class="clip">${escapeHtml(goraCardChipText(c))}</span>`;
  return link
    ? `<button class="chip card-chip ${tone}" ${act('goraFromRoom', c.key)} title="${escapeHtml(`${title}\nเปิดในแท็บการ์ด Gora`)}">${inner}</button>`
    : `<span class="card-chip ${tone}" title="${escapeHtml(title)}">${inner}</span>`;
}

/** `group` (a status-group key) makes the card draggable within that group; `action` runs on a click. */
function rcardHtml(s, current = false, group = '', action = 'selectRoom') {
  const st = roomState(s);
  const dragAttrs = group
    ? ` data-id="${escapeHtml(s.id)}" data-group="${escapeHtml(group)}" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"`
    : '';
  const hint = group ? '\nลากเพื่อสลับลำดับ (Alt+↑/↓)' : '';
  const pillCls = st.key === 'idle' || st.key === 'closed' ? '' : `s-${st.key}`;
  const avatarCls = st.key === 'idle' ? '' : `s-${st.key}`;
  const time = relTime(s.lifecycle === 'history' && s.closedAt ? s.closedAt : s.updatedAt);
  const stage = STAGES[stageIndex(s)].label;
  const tool = !ACTIVE_STATES.has(st.key)
    ? ''
    : st.key === 'work' && s.currentTool && s.currentTool !== 'Idle'
    ? `${stage} · ${s.currentTool}`
    : stage;
  return `
    <button class="rcard" ${act(action, s.id)} aria-current="${current}"${dragAttrs}${action === 'openRoomModal' ? ' aria-haspopup="dialog"' : ''} title="${escapeHtml((s.cwd || '') + hint)}">
      <span class="avatar ${avatarCls}" role="img" aria-label="${escapeHtml(st.label)}">${icon(st.glyph, 20)}${s.pinned ? `<span class="pin-dot">${icon('pin', 11)}</span>` : ''}</span>
      <span class="rc-top"><span class="rc-name">${escapeHtml(s.room)}</span><time class="rc-time" datetime="${escapeHtml(s.updatedAt || '')}">${escapeHtml(time)}</time></span>
      <span class="rc-state"><span class="pill ${pillCls}">${escapeHtml(PILL_LABEL[st.key] || st.label)}</span>${stageDotsHtml(s)}${tool ? `<span class="rc-tool">${escapeHtml(tool)}</span>` : ''}</span>
      ${roomSummaryHtml(s)}
      <span class="rc-foot">
        <span class="branch">${icon('branch', 12)}${escapeHtml(s.branch || '-')}</span>
        ${subAgentChipHtml(s)}
        ${questChipHtml(s)}
        ${cardChipHtml(s)}
      </span>
    </button>`;
}

/* ---------- Focus ---------- */
function renderFocus() {
  const el = $('#focus');
  el.classList.toggle('is-expanded', ui.expanded);
  document.body.classList.toggle('is-focus-expanded', ui.expanded);
  const s = selected();
  if (!s) {
    saveDraft();
    mountedFocusId = null;
    setHTML(
      el,
      `<div class="focus-empty"><div>
        <h2>${appState.sessions.length ? 'เลือกห้องจากรายการด้านซ้าย' : 'ยังไม่มีห้อง Agent'}</h2>
        <p>${appState.sessions.length ? 'หรือเปลี่ยนตัวกรอง' : 'เปิด claude ใน terminal ที่ติดตั้ง hooks แล้ว ห้องจะขึ้นที่นี่เอง'}</p>
        <div class="row">
          <button class="btn btn-primary" ${act('openSpawn')}>${icon('plus', 15)}ห้องใหม่</button>
          <button class="btn" ${act('scanTerminals')}>${icon('refresh', 15)}สแกน terminal</button>
        </div>
      </div></div>`
    );
    return;
  }

  if (mountedFocusId !== s.id || !$('#f-head', el)) {
    saveDraft();
    mountedFocusId = s.id;
    el.__html = null;
    el.innerHTML = `
      <div class="focus-scroll">
        <div class="focus-head" id="f-head"></div>
        <div id="f-step"></div>
        <div id="f-notice" style="display:flex; flex-direction:column; gap:10px"></div>
        <div id="f-tldr"></div>
        <div class="output">
          <div class="output-head" id="f-out-head"></div>
          <div class="output-body" id="f-out" tabindex="0" aria-label="Live output"></div>
          <div id="f-think"></div>
        </div>
      </div>
      <div class="composer" id="f-composer"></div>`;
    $('#f-out').addEventListener('scroll', onOutputScroll);
    renderComposer(s);
  }

  setHTML($('#f-head'), focusHeadHtml(s));
  setHTML($('#f-step'), stepperHtml(s));
  setHTML($('#f-notice'), noticesHtml(s));
  setHTML(
    $('#f-tldr'),
    s.tldr || s.goal
      ? `<div class="tldr"><span class="tldr-label">TL;DR</span><span class="tldr-text" title="${escapeHtml(plainText(s.tldr || s.goal))}">${formatInline(escapeHtml(s.tldr || s.goal))}</span></div>`
      : ''
  );
  setHTML($('#f-out-head'), outputHeadHtml(s));
  setHTML($('#f-think'), thinkingHtml(s));
  syncOutput(s);
  updateComposerState(s);
}

/**
 * The line under the chat while a turn runs: a message sent from here shows nothing in the
 * output until Claude writes to its transcript, so without this the room looks frozen.
 * Claude is "thinking" until its first tool starts; after that the line names the tool.
 */
function thinkingHtml(s) {
  if (s.lifecycle === 'history' || s.status !== 'working') return '';
  const tool = String(s.currentTool || '');
  const thinking = !tool || tool === 'Thinking...' || tool === 'Idle' || tool === 'Ready';
  const label = thinking ? 'Claude กำลังคิด…' : 'Claude กำลังทำงาน';
  return `<div class="output-think" role="status" aria-live="polite">${icon('spinner', 14)}<span class="think-label">${label}</span>${thinking ? '' : `<span class="think-tool" title="${escapeHtml(tool)}">${escapeHtml(tool)}</span>`}</div>`;
}

/**
 * Context window use, on request: a "เช็ค context" button until the room has been checked, then
 * the reading and when it was taken. It does not update on its own; a click reads it again.
 */
function ctxChipHtml(s) {
  const st = ctxChecks.get(s.id);
  if (st && st.loading) {
    return `<button class="chip" disabled aria-busy="true">${icon('spinner', 14)}<span>กำลังเช็ค context…</span></button>`;
  }
  const d = st && st.data;
  if (!d) {
    return `<button class="chip" ${act('checkContext', s.id)} title="อ่าน context ที่ห้องนี้ใช้ ณ ข้อความล่าสุดของ Claude (ไม่อัปเดตเอง)">${icon('layers', 14)}<span>เช็ค context</span></button>`;
  }
  const at = escapeHtml(clock(d.checkedAt));
  if (typeof d.usedPct !== 'number') {
    return `<button class="chip" ${act('checkContext', s.id)} title="ยังไม่มีข้อความจาก Claude ในห้องนี้ · เช็คเมื่อ ${at} · คลิกเพื่อเช็คใหม่">${icon('layers', 14)}<span>ctx —</span><span class="dim">${at}</span></button>`;
  }
  const pct = d.usedPct;
  const cls = pct > 85 ? 'is-low' : pct > 60 ? 'is-mid' : '';
  const size = d.windowTokens % 1e6 === 0 ? `${d.windowTokens / 1e6}M` : formatTokens(d.windowTokens);
  const title = `Context ใช้ไป ${formatTokens(d.contextTokens)} จาก ${size} tokens (${pct}%) ณ ข้อความล่าสุดของ Claude · เช็คเมื่อ ${clock(d.checkedAt)} · คลิกเพื่อเช็คใหม่`;
  return `<button class="chip num" ${act('checkContext', s.id)} title="${escapeHtml(title)}">${icon('layers', 14)}<span>ctx ${escapeHtml(Math.round(pct))}%</span><span class="bar ctx-mini ${cls}" aria-hidden="true"><i style="width:${pct > 0 ? Math.max(2, pct) : 0}%"></i></span><span class="dim">${at}</span></button>`;
}

function focusHeadHtml(s) {
  const fam = modelFamily(s.model);
  const effort = knownEffort(s);
  const connected = s.pid || s.paneId || s.wrapperConnected;
  return `
    <div class="title-row">
      <h1 id="f-title" title="${escapeHtml(s.room)}">${escapeHtml(s.room)}</h1>
      <button class="icon-btn icon-btn-sm" ${act('openEdit', s.id)} aria-label="แก้ไขชื่อห้อง" title="แก้ไขชื่อห้อง หมวดหมู่ และเป้าหมาย">${icon('edit', 15)}</button>
      <div class="title-actions">
        <button class="btn btn-ghost btn-sm" ${act('openInVsCode', s.id, '', 1)} title="เปิดโฟลเดอร์ห้องนี้ใน VS Code">${icon('editor', 15)}VS Code</button>
        <button class="icon-btn" ${act('togglePin', s.id, !s.pinned)} aria-pressed="${Boolean(s.pinned)}" aria-label="${s.pinned ? 'เลิกปักหมุด' : 'ปักหมุด'}" title="${s.pinned ? 'เลิกปักหมุด' : 'ปักหมุดไว้บนสุด'}">${icon('pin', 16)}</button>
        <button class="icon-btn" ${act('openMore', s.id)} aria-label="คำสั่งเพิ่มเติม" title="คำสั่งเพิ่มเติม">${icon('more', 18)}</button>
        ${
          ui.modalId === s.id
            ? `<button class="btn btn-ghost btn-sm" ${act('selectRoom', s.id)} aria-label="เปิดในหน้า Live" title="เปิดห้องนี้ในหน้า Live">${icon('rows', 15)}<span class="open-live-text">เปิดในหน้า Live</span></button>
        <button class="icon-btn" ${act('closeRoomModal')} aria-label="ปิด" title="ปิด (Esc)">${icon('x', 18)}</button>`
            : ''
        }
      </div>
    </div>
    <div class="meta-row">
      <span class="chip mono" title="${escapeHtml(s.cwd || '')}">${icon('branch', 14)}<span class="clip">${escapeHtml(s.branch || '-')}</span></span>
      <button class="chip" ${act('openModel', s.id)} title="เปลี่ยน model และ effort (ส่ง /model และ /effort เข้า terminal)" ${s.lifecycle === 'history' ? 'disabled' : ''}>
        ${icon('spark', 14)}<span>${escapeHtml(fam ? modelLabel(s.model) : 'Model')}</span>${effort ? `<span style="color:var(--text-3)">${escapeHtml(effort)}</span>` : ''}${icon('chevronDown', 14)}
      </button>
      ${ctxChipHtml(s)}
      ${questChipHtml(s, { link: true })}
      ${cardChipHtml(s, { link: true })}
      ${
        s.lifecycle !== 'history' && !connected
          ? `<span class="chip" title="ยังไม่พบ terminal ของห้องนี้ คำสั่งจะเข้าคิวไว้ หรือเปิดโหมดพื้นหลัง">${icon('plug', 14)}ยังไม่เชื่อม terminal</span>`
          : ''
      }
    </div>`;
}

function stepperHtml(s) {
  const idx = stageIndex(s);
  const finished = s.status === 'done' || s.lifecycle === 'history';
  const key = roomState(s).key;
  const attn = key === 'attn';
  const active = !finished && ACTIVE_STATES.has(key);
  const label = active ? STAGES[idx].label : finished ? 'เสร็จแล้ว' : 'ว่าง รอคำสั่งถัดไป';
  return `<div class="stepper" aria-label="ขั้นตอน: ${escapeHtml(label)}">${STAGES.map((st, i) => {
    const done = finished || (active && i < idx);
    const now = active && i === idx;
    const cls = done ? 'is-done' : now ? `is-now${attn ? ' is-attn' : ''}` : '';
    const line = i < STAGES.length - 1 ? `<span class="step-line ${done ? 'is-done' : ''}"></span>` : '';
    return `<span class="step ${cls}" ${now ? 'aria-current="step"' : ''}><span class="step-icon">${icon(done ? 'check' : st.icon, 13)}</span>${st.label}</span>${line}`;
  }).join('')}</div>`;
}

/** A room's sub-agent count in the list: how many are running, or how many it has run. */
function subAgentChipHtml(s) {
  const all = (s.subAgents || []).length;
  if (!all) return '';
  const running = (s.subAgents || []).filter((a) => a && a.state === 'working').length;
  const title = running ? `Sub-agent กำลังทำงาน ${running} ตัว` : `Sub-agent ${all} ตัวในห้องนี้`;
  return `<span class="${running ? 'is-running' : ''}" title="${escapeHtml(title)}">${icon('agents', 12)}${running || all}</span>`;
}

function noticesHtml(s) {
  const parts = [];
  if (s.lifecycle === 'history') {
    parts.push(`
      <div class="notice is-closed">${icon('closed', 18)}
        <div class="notice-text"><span>ปิด tab ไปเมื่อ ${escapeHtml(relTime(s.closedAt || s.updatedAt))} ที่แล้ว</span><span class="notice-sub mono">${escapeHtml(s.cwd || '')}</span></div>
        <button class="btn btn-sm" ${act('resumeRoom', s.id)}>${icon('play', 14)}เปิดต่อ</button>
      </div>`);
  }
  if (s.quotaHold) {
    const u = appState.usageGuard || {};
    parts.push(`
      <div class="notice is-hold">${icon('pauseCircle', 18)}
        <div class="notice-text">
          <span>${s.quotaHold.final ? 'บันทึก checkpoint แล้ว พักรอ usage reset' : 'ให้ทำ step ปัจจุบันให้จบก่อน แล้วจะพักรอ reset'}</span>
          <span class="notice-sub">ทำงานต่ออัตโนมัติ ${escapeHtml(clock(u.resetAt || s.quotaHold.resumeAt))}${s.savedCheckpoint && s.savedCheckpoint.goal ? ` · งาน: ${escapeHtml(plainText(s.savedCheckpoint.goal))}` : ''}</span>
        </div>
        <button class="btn btn-sm" ${act('resumeNow')}>${icon('play', 14)}ทำต่อเลย</button>
      </div>`);
  }
  if (s.lifecycle !== 'history') {
    const agents = liveAgentsHtml(s);
    if (agents) parts.push(agents);
    const ask = askHtml(s);
    if (ask) parts.push(ask);
  }
  return parts.join('');
}

/* ---------- Sub-agents and the queue: rules (pure; test/send-now.test.js runs this block in node) ---------- */

// A sub-agent that has just finished stays on screen this long, so the room says when it ended
// instead of the row simply vanishing.
const AGENT_DONE_LINGER_MS = 3 * 60 * 1000;
const LIVE_AGENT_ROWS = 4;

/** Sub-agents of the room, newest first: the running ones, then any that just finished. */
function liveAgents(s, now = Date.now()) {
  return (s.subAgents || [])
    .filter((a) => a && typeof a === 'object')
    .filter(
      (a) =>
        a.state === 'working' ||
        (a.completedAt && now - Date.parse(a.completedAt) < AGENT_DONE_LINGER_MS)
    )
    .sort((a, b) => {
      if ((a.state === 'working') !== (b.state === 'working')) return a.state === 'working' ? -1 : 1;
      return Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0);
    });
}

/**
 * The words on the button that makes Claude Code take the queue now, or null where there is no
 * button: nothing waiting, a closed room, or a room with no terminal to press keys in. The key
 * sends the whole queue at once, so the label counts what will go.
 */
function queuedSendLabel(s, count) {
  if (!s || !s.pid || s.lifecycle === 'history' || !(count >= 1)) return null;
  return count > 1 ? `ส่งทั้ง ${count} ข้อความเลย` : 'ส่งเลย';
}

/* ---------- Sub-agents and the queue ---------- */

/**
 * Sub-agents running in the room, above the chat. Claude Code runs them in the background, so
 * nothing about them reaches the room's own output; without this the room looks idle while
 * several agents work. The Agents panel holds the full list, this holds what is happening now.
 */
function liveAgentsHtml(s) {
  const subs = liveAgents(s);
  if (!subs.length) return '';
  const running = subs.filter((a) => a.state === 'working').length;
  const shown = subs.slice(0, LIVE_AGENT_ROWS);
  const rest = subs.length - shown.length;
  const head = running
    ? `Sub-agent กำลังทำงาน ${running} ตัว`
    : 'Sub-agent เพิ่งทำงานเสร็จ';
  const row = (a) => {
    const done = a.state !== 'working';
    const since = done ? a.completedAt : a.startedAt;
    return `<div class="live-agent${done ? ' is-done' : ''}">
      <span class="avatar ${done ? 's-done' : 's-work'}">${icon(done ? 'checkCircle' : 'spinner', 15)}</span>
      <span class="live-agent-name" title="${escapeHtml(a.name || '')}">${escapeHtml(String(a.name || '').replace(/^Sub-Agent:\s*/, ''))}</span>
      <span class="live-agent-tool mono" title="${escapeHtml(a.tool || '')}">${escapeHtml(a.tool || '')}</span>
      <time title="${escapeHtml(done ? `เสร็จ ${clock(a.completedAt)}` : `เริ่ม ${clock(a.startedAt)}`)}">${done ? `เสร็จ ${escapeHtml(relTime(since))}` : escapeHtml(relTime(since))}</time>
    </div>`;
  };
  return `<div class="notice is-agents live-agents">
    ${icon('agents', 18)}
    <div class="notice-text">
      <span class="live-agents-head">${escapeHtml(head)}</span>
      <div class="live-agent-rows">${shown.map(row).join('')}</div>
      ${rest > 0 ? `<span class="notice-sub">และอีก ${rest} ตัว — เปิดแผง Agents เพื่อดูทั้งหมด</span>` : ''}
    </div>
  </div>`;
}

/** Tabs for a prompt with several questions: which is on screen, which are answered, then submit. */
function askTabsHtml(s, p) {
  const n = p.questions.length;
  const allAnswered = p.questions.every((q) => q.answered);
  // The terminal's own position: a question, the submit step (n), or unknown (-1) when the
  // screen matches neither; then tabs can't be stepped to.
  const at = p.activeQuestion >= 0 ? p.activeQuestion : p.reviewStep || allAnswered ? n : -1;
  const tab = (i, label, done) => {
    const isCur = i === at;
    const mark = done ? icon('check', 12) : i < n ? String(i + 1) : icon('send', 11);
    return `<button class="ask-tab ${isCur ? 'is-current' : ''} ${done ? 'is-done' : ''}" role="tab" aria-selected="${isCur}"
        ${at >= 0 && !isCur ? act('askTab', s.id, i, at) : 'disabled'}
        title="${escapeHtml(i < n ? p.questions[i].question : 'ตรวจคำตอบแล้วส่ง')}"><span class="ask-tab-mark">${mark}</span>${escapeHtml(label)}</button>`;
  };
  return `<div class="ask-tabs" role="tablist" aria-label="คำถาม ${n} ข้อ">${p.questions
    .map((q, i) => tab(i, q.header || `ข้อ ${i + 1}`, q.answered))
    .join('')}${tab(n, 'ส่งคำตอบ', false)}</div>`;
}

// Ticks chosen on the dashboard for a multi-select question, sent to the terminal in one go
// (ticking in the terminal one by one redraws the prompt after every click).
// Key: room + question text -> Set of the option positions that should end up ticked.
const askDrafts = new Map();

function askDraftKey(s, p) {
  return `${s.id}|${p.question}`;
}

function isDraftable(p, o) {
  return Boolean(p.multiSelect && o.claude && typeof o.checked === 'boolean');
}

/** Whether the option shows as ticked: the dashboard's pending choice, else the terminal's. */
function draftTicked(s, p, o) {
  const draft = askDrafts.get(askDraftKey(s, p));
  return draft && isDraftable(p, o) ? draft.has(o.index) : Boolean(o.checked);
}

function multiSubmitHtml(s, p) {
  const draft = askDrafts.get(askDraftKey(s, p));
  const ticked = p.options.filter((o) => isDraftable(p, o) && draftTicked(s, p, o)).length;
  const pending = Boolean(draft) && p.options.some((o) => isDraftable(p, o) && draft.has(o.index) !== Boolean(o.checked));
  // It moves on by the terminal's "Next" row (older Claude Code) or its tab bar (→).
  const label = p.nextIndex || p.tabBar ? `ยืนยัน ${ticked} ข้อ แล้วไปต่อ` : `ยืนยัน ${ticked} ข้อ`;
  return `
    <div class="ask-submit">
      <button class="btn btn-attn btn-sm" ${act('submitMulti', s.id)}>${icon('check', 14)}${escapeHtml(label)}</button>
      <span class="ask-note">${pending ? 'ยังไม่ได้ส่งเข้า terminal กดยืนยันเพื่อส่งทีเดียว' : 'ติ๊กได้หลายข้อ แล้วกดยืนยันทีเดียว'}</span>
    </div>`;
}

function askHtml(s) {
  const p = s.interactivePrompt;
  // Drafts belong to the question on screen now; drop this room's older ones.
  if (p && p.question) {
    const keep = askDraftKey(s, p);
    for (const k of askDrafts.keys()) if (k.startsWith(`${s.id}|`) && k !== keep) askDrafts.delete(k);
  }
  const multi = Boolean(p && Array.isArray(p.questions) && p.questions.length > 1);
  const tabKey = (dir) =>
    multi
      ? `<button class="key" ${act('sendKey', s.id, dir)} aria-label="${dir === 'left' ? 'คำถามก่อนหน้า' : 'คำถามถัดไป'}" title="${dir === 'left' ? 'คำถามก่อนหน้า' : 'คำถามถัดไป'}">${dir === 'left' ? '←' : '→'}</button>`
      : '';
  const keys = `
    <div class="ask-keys">
      ${tabKey('left')}
      <button class="key" ${act('sendKey', s.id, 'up')} aria-label="เลื่อนขึ้น" title="เลื่อนขึ้น">${icon('arrowUp', 13)}</button>
      <button class="key" ${act('sendKey', s.id, 'down')} aria-label="เลื่อนลง" title="เลื่อนลง">${icon('arrowDown', 13)}</button>
      ${tabKey('right')}
      <button class="key" ${act('sendKey', s.id, 'enter')} aria-label="Enter" title="Enter">${icon('enter', 13)}</button>
      <button class="key" ${act('sendKey', s.id, 'esc')} title="ยกเลิก (Esc)">Esc</button>
    </div>`;
  if (p && Array.isArray(p.options) && p.options.length) {
    const cur = p.currentIndex || 1;
    // Screen-read context lines are only shown when Claude's own question text isn't known,
    // or on the submit step (its warning, e.g. "Some questions are unanswered").
    const context =
      (p.source !== 'claude' || p.reviewStep) && Array.isArray(p.context) && p.context.length
        ? `<div class="ask-context">${p.context.slice(0, 4).map((l) => `<div>${escapeHtml(l)}</div>`).join('')}</div>`
        : '';
    const chips = [
      p.header && !multi ? `<span class="ask-chip">${escapeHtml(p.header)}</span>` : '',
      p.multiSelect ? '<span class="ask-chip">เลือกได้หลายข้อ</span>' : '',
    ].join('');
    const cursorOpt = p.options.find((o) => o.index === cur);
    const preview = cursorOpt && cursorOpt.preview ? `<pre class="ask-preview">${escapeHtml(cursorOpt.preview)}</pre>` : '';
    return `
      <div class="ask" role="group" aria-label="Claude ถามคุณ">
        ${multi ? askTabsHtml(s, p) : ''}
        <div class="ask-head">${icon('alert', 16)}<div class="ask-q">${escapeHtml(p.question)}${chips ? `<div class="ask-chips">${chips}</div>` : ''}</div></div>
        ${context}
        <div class="ask-options">${p.options.map((o) => {
          const isCur = o.active || o.index === cur;
          const draftable = isDraftable(p, o);
          const ticked = draftTicked(s, p, o);
          const changed = draftable && ticked !== Boolean(o.checked);
          const check =
            typeof o.checked === 'boolean'
              ? `<span class="opt-check ${ticked ? 'is-on' : ''} ${changed ? 'is-pending' : ''}" role="img" aria-label="${ticked ? 'เลือกแล้ว' : 'ยังไม่เลือก'}">${icon('check', 12)}</span>`
              : '';
          // Claude's multi-select options tick on the dashboard; everything else goes straight to the terminal.
          const action = draftable ? act('toggleDraft', s.id, o.index) : act('chooseOption', s.id, o.index, cur, o.number, o.label);
          const hint = draftable ? (ticked ? 'เอาออก' : 'ติ๊ก') : isCur ? 'Enter' : 'เลือก';
          return `<button class="opt ${isCur && !draftable ? 'is-cursor' : ''} ${draftable && ticked ? 'is-ticked' : ''}" ${action} ${draftable ? `aria-pressed="${ticked}"` : ''}>
              <span class="key">${escapeHtml(o.number)}</span>${check}
              <span class="opt-body"><span class="opt-label">${escapeHtml(o.label)}</span>${o.description ? `<span class="opt-desc">${escapeHtml(o.description)}</span>` : ''}</span>
              <span class="opt-hint">${hint}</span></button>`;
        }).join('')}</div>
        ${p.multiSelect && p.options.some((o) => isDraftable(p, o)) ? multiSubmitHtml(s, p) : ''}
        ${preview}
        ${keys}
      </div>`;
  }
  if (p && Array.isArray(p.questions) && p.questions.length) {
    // Claude's questions are open but this terminal layout couldn't be read: list them and let
    // the keys drive the terminal until the screen is recognised again.
    return `
      <div class="ask" role="group" aria-label="Claude ถามคุณ">
        ${multi ? askTabsHtml(s, p) : ''}
        <div class="ask-head">${icon('alert', 16)}<div class="ask-q">Claude ถามคุณ${multi ? ` ${p.questions.length} ข้อ` : ''}<div class="ask-chips"><span class="ask-chip">ตอบใน terminal หรือใช้ปุ่มด้านล่าง</span></div></div></div>
        <ol class="ask-list">${p.questions
          .map((q) => `<li><span class="ask-list-q">${escapeHtml(q.question)}</span><span class="ask-list-o">${q.options.map((o) => escapeHtml(o.label)).join(' · ')}</span></li>`)
          .join('')}</ol>
        ${keys}
      </div>`;
  }
  if (s.pendingAction) {
    return `
      <div class="ask" role="group" aria-label="รอยืนยัน">
        <div class="ask-head">${icon('alert', 16)}<div class="ask-q">รอยืนยัน <span class="mono" style="font-weight:500">${escapeHtml(s.pendingAction)}</span></div></div>
        <div style="display:flex; gap:6px; padding-left:26px; flex-wrap:wrap">
          <button class="btn btn-attn btn-sm" ${act('approve', s.id)}>${icon('check', 14)}อนุญาต</button>
          <button class="btn btn-sm" ${act('sendKey', s.id, 'esc')}>ปฏิเสธ (Esc)</button>
        </div>
      </div>`;
  }
  return '';
}

function outputHeadHtml(s) {
  // In focus mode the header is all that is left of the room's chrome: name and status.
  const st = s && roomState(s);
  const title =
    ui.expanded && s
      ? `${escapeHtml(s.room)}<span class="pill ${st.key === 'idle' || st.key === 'closed' ? '' : `s-${st.key}`}">${escapeHtml(PILL_LABEL[st.key] || st.label)}</span>`
      : 'Live output';
  return `
    <span class="output-title">${icon('terminal', 14)}${title}</span>
    <button class="icon-btn icon-btn-sm ${ui.mdMode ? '' : 'is-on'}" ${act('toggleMd')} aria-pressed="${!ui.mdMode}" aria-label="แสดงข้อความดิบ" title="${ui.mdMode ? 'แสดงข้อความดิบ (raw)' : 'แสดงแบบจัดรูปแบบ (Markdown)'}">${icon(ui.mdMode ? 'code' : 'text', 15)}</button>
    <button class="btn btn-ghost btn-sm" ${act('fontSize', -1)} aria-label="ตัวอักษรเล็กลง" title="ตัวอักษรเล็กลง">A−</button>
    <button class="btn btn-ghost btn-sm" ${act('fontSize', 1)} aria-label="ตัวอักษรใหญ่ขึ้น" title="ตัวอักษรใหญ่ขึ้น">A+</button>
    <button class="icon-btn icon-btn-sm" ${act('copyOutput')} aria-label="คัดลอก" title="คัดลอกข้อความ">${icon('copy', 15)}</button>
    <button class="icon-btn icon-btn-sm" ${act('toggleExpand')} aria-pressed="${ui.expanded}" aria-label="${ui.expanded ? 'ออกจากโหมดเต็มจอ' : 'เต็มจอ'}" title="${ui.expanded ? 'ออกจากโหมดเต็มจอ (Esc)' : 'เต็มจอ อ่านและสั่งงานห้องนี้อย่างเดียว (F)'}">${icon(ui.expanded ? 'collapse' : 'expand', 15)}</button>`;
}

function onOutputScroll(e) {
  const el = e.currentTarget;
  if (!mountedFocusId) return;
  scrollState.set(mountedFocusId, {
    top: el.scrollTop,
    stick: el.scrollHeight - el.scrollTop - el.clientHeight <= 32,
  });
}

/* ---------- Transcript viewer ---------- */
// Reads any Claude session by id (a search result, an automated run), not only a room's own.
// Pages back from the end, or opens at one entry (`at`, a byte offset) and pages both ways.
// Shared by the search and the automated-runs views: openTranscriptViewer(sessionId, opts).
const viewer = { open: false, sessionId: null, title: '', meta: null, lines: [], from: 0, to: 0, olderDone: true, newerDone: true, loading: false, mark: '' };

async function openTranscriptViewer(sessionId, { title = '', at = null, mark = '' } = {}) {
  Object.assign(viewer, { open: true, sessionId, title, meta: null, lines: [], from: 0, to: 0, olderDone: true, newerDone: true, loading: true, mark });
  renderViewer();
  const q = at !== null && at !== undefined ? `&at=${encodeURIComponent(at)}` : '';
  const r = await getJson(`/api/transcript?sessionId=${encodeURIComponent(sessionId)}&limit=60${q}`);
  if (viewer.sessionId !== sessionId) return; // another one was opened meanwhile
  viewer.loading = false;
  if (!r || !r.ok) {
    renderViewer();
    return toast('เปิดบทสนทนาไม่ได้', 'err');
  }
  Object.assign(viewer, { meta: r.meta, lines: r.lines, from: r.from, to: r.to, olderDone: r.done, newerDone: !(r.to < (r.meta && r.meta.size)) });
  renderViewer({ scroll: at !== null && at !== undefined ? 'bottom-mark' : 'bottom' });
}

function viewerMetaText(m) {
  if (!m) return '';
  const when = m.startedAt ? new Date(m.startedAt).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const kind = /^sdk-/.test(m.entrypoint || '') ? 'งานอัตโนมัติ' : m.entrypoint === 'cli' ? 'terminal' : m.entrypoint || '';
  return [m.cwd, when, kind].filter(Boolean).join(' · ');
}

/** Wraps occurrences of `mark` (already escaped HTML text) in <mark>, outside tags. */
function markText(html, mark) {
  if (!mark) return html;
  const needle = escapeHtml(mark).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return html.replace(/(>|^)([^<]*)/g, (m0, gt, text) => gt + text.replace(new RegExp(needle, 'gi'), (x) => `<mark>${x}</mark>`));
}

function renderViewer({ scroll = null } = {}) {
  let el = $('#viewer');
  let scrim = $('#viewer-scrim');
  if (!viewer.open) {
    if (el) el.hidden = true;
    if (scrim) scrim.hidden = true;
    return;
  }
  if (!el) {
    // A scrim behind the sheet dims the dashboard around its inset and closes it on a click.
    scrim = document.createElement('div');
    scrim.id = 'viewer-scrim';
    scrim.className = 'scrim';
    scrim.setAttribute('data-act', 'closeViewer');
    scrim.setAttribute('aria-hidden', 'true');
    document.body.appendChild(scrim);
    el = document.createElement('div');
    el.id = 'viewer';
    el.className = 'viewer';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    document.body.appendChild(el);
  }
  scrim.hidden = false;
  el.hidden = false;
  const body = $('#viewer-body', el);
  const prevTop = body ? body.scrollTop : 0;
  const prevHeight = body ? body.scrollHeight : 0;
  const older = viewer.loading
    ? '<div class="output-older">กำลังโหลด…</div>'
    : viewer.olderDone
    ? '<div class="output-start">เริ่มต้น session</div>'
    : `<div class="output-older"><button class="btn btn-ghost btn-sm" ${act('viewerOlder')}>${icon('arrowUp', 14)}โหลดข้อความก่อนหน้า</button></div>`;
  const newer = viewer.newerDone || viewer.loading
    ? ''
    : `<div class="output-older"><button class="btn btn-ghost btn-sm" ${act('viewerNewer')}>${icon('arrowDown', 14)}อ่านต่อ</button></div>`;
  el.setAttribute('aria-label', `บทสนทนา ${viewer.title || ''}`);
  el.innerHTML = `
    <div class="viewer-bar">
      <div class="viewer-head"><b>${escapeHtml(viewer.title || 'บทสนทนา')}</b><span>${escapeHtml(viewerMetaText(viewer.meta))}</span></div>
      <button class="icon-btn" ${act('closeViewer')} aria-label="ปิด" title="ปิด (Esc)">${icon('x', 18)}</button>
    </div>
    <div class="viewer-body output-body" id="viewer-body" tabindex="0">${older}${markText(renderMarkdown(viewer.lines.join('\n\n'), { sessionId: viewer.sessionId }), viewer.mark)}${newer}</div>`;
  const nb = $('#viewer-body', el);
  if (scroll === 'bottom' || scroll === 'bottom-mark') nb.scrollTop = nb.scrollHeight;
  else if (scroll === 'keep-older') nb.scrollTop = prevTop + (nb.scrollHeight - prevHeight);
  else nb.scrollTop = prevTop;
  if (scroll === 'bottom-mark') {
    const marks = nb.querySelectorAll('mark');
    if (marks.length) marks[marks.length - 1].scrollIntoView({ block: 'center' });
  }
}

/* ---------- Reading back ---------- */
// The live preview carries only a room's latest ~30 lines. Older messages of its session are
// fetched a page at a time from where that preview starts (`previewFrom`, a byte offset in the
// room's own transcript) and kept here per room, so they survive updates of the live part.
const olderMsgs = new Map(); // room id -> { lines, from, anchor, transcript, done, loading }

function olderFor(s) {
  const st = olderMsgs.get(s.id);
  if (!st) return null;
  if (st.transcript !== s.transcriptPath) {
    olderMsgs.delete(s.id); // the room moved to another session (e.g. /clear): start over
    return null;
  }
  // The live preview moved forward: refill everything between the oldest loaded line and the
  // new preview start, so nothing falls into the gap.
  if (Number.isFinite(s.previewFrom) && s.previewFrom !== st.anchor && !st.loading) {
    const anchor = s.previewFrom;
    st.loading = true;
    getJson(`/api/session/conversation?sessionId=${encodeURIComponent(s.id)}&before=${anchor}&since=${st.from}`).then((r) => {
      st.loading = false;
      if (r && r.ok) {
        st.lines = r.lines;
        st.anchor = anchor;
      }
      const current = appState.sessions.find((x) => x.id === s.id);
      if (current && mountedFocusId === s.id) syncOutput(current, true);
    });
  }
  return st;
}

async function getJson(url) {
  try {
    const res = await apiFetch(url);
    return await res.json();
  } catch {
    return null;
  }
}

/** Everything the output shows for a room: loaded older messages, then the live preview. */
function outputText(s) {
  const st = olderFor(s);
  const older = st && st.lines.length ? `${st.lines.join('\n\n')}\n\n` : '';
  // Messages sent while Claude worked wait in its queue: show them where they will land.
  const queued = (s.queuedMessages || []).map((q) => `${QUEUED_MARK} ${String(q).trim()}`).join('\n\n');
  return older + (s.screenPreview || '') + (queued ? `\n\n${queued}` : '');
}

// Whether anything precedes the live preview. The server's preview holds the session's last
// PREVIEW_LINES conversation lines (TAIL_MIN_LINES in transcript-parser), so a shorter preview is
// usually the whole session; bookkeeping records still put its first entry past byte 0. A one-line
// page settles it (the preview may also stop short at the server's byte limit), once per start.
const PREVIEW_LINES = 30;
const olderProbes = new Map(); // room id -> { from, transcript, none: true | false | null (asking) }

function previewEntryCount(text) {
  return String(text || '')
    .split('\n\n')
    .filter((chunk) => isTurnStart(chunk.trim())).length;
}

/** true / false, or null while the server is being asked. */
function olderExists(s) {
  if (previewEntryCount(s.screenPreview) >= PREVIEW_LINES) return true;
  const known = olderProbes.get(s.id);
  if (known && known.from === s.previewFrom && known.transcript === s.transcriptPath) {
    return known.none === null ? null : !known.none;
  }
  const probe = { from: s.previewFrom, transcript: s.transcriptPath, none: null };
  olderProbes.set(s.id, probe);
  getJson(`/api/session/conversation?sessionId=${encodeURIComponent(s.id)}&before=${s.previewFrom}&limit=1`).then((r) => {
    // A failed probe keeps the button: paging back still works or says what went wrong.
    probe.none = Boolean(r && r.ok && r.done && !(r.lines || []).length);
    const current = appState.sessions.find((x) => x.id === s.id);
    if (current && mountedFocusId === s.id) syncOutput(current, true);
  });
  return null;
}

function olderControlHtml(s) {
  const st = olderMsgs.get(s.id);
  if (!Number.isFinite(s.previewFrom) || s.previewFrom < 0) return '';
  const start = `<div class="output-start">เริ่มต้น session</div>`;
  if (s.previewFrom === 0 || (st && st.done)) return start;
  if (!st || !st.lines.length) {
    const older = olderExists(s);
    if (older === false) return start;
    if (older === null) return '';
  }
  return `<div class="output-older"><button class="btn btn-ghost btn-sm" ${act('loadOlder', s.id)} ${st && st.loading ? 'disabled' : ''}>${icon('arrowUp', 14)}${st && st.loading ? 'กำลังโหลด…' : 'โหลดข้อความก่อนหน้า'}</button></div>`;
}

function syncOutput(s, force = false) {
  const body = $('#f-out');
  if (!body) return;
  body.style.fontSize = `${ui.fontSize}px`;
  const text = outputText(s);
  const control = olderControlHtml(s);
  // The "send it now" button on a waiting message depends on the room having a terminal, which
  // the text itself does not show, so it joins the key that decides whether to redraw.
  const mode = `${ui.mdMode ? 'md' : 'raw'}|${s.pid ? 'pid' : 'nopid'}|${s.lifecycle}`;
  if (!force && body.__text === text && body.__mode === mode && body.__control === control) return;
  body.__text = text;
  body.__mode = mode;
  body.__control = control;
  body.classList.toggle('is-raw', !ui.mdMode);
  if (!text) {
    body.innerHTML = `<div class="output-empty">ยังไม่มีข้อความจากห้องนี้</div>`;
  } else if (ui.mdMode) {
    body.innerHTML = control + renderMarkdown(text, { sessionId: s.id, room: s });
  } else {
    body.innerHTML = `${control}<div class="output-raw"></div>`;
    body.querySelector('.output-raw').textContent = text;
  }
  const saved = scrollState.get(s.id);
  body.scrollTop = !saved || saved.stick ? body.scrollHeight : saved.top;
}

/* ---------- Slash menu: rules (pure) ---------- */
// The box holds only "/" and the start of a command name (no space yet): the menu is for finding
// a command, and goes away once the person is typing its arguments.
const SLASH_QUERY_RE = /^\/([\w:.-]*)$/;
const SLASH_MAX = 60;

/**
 * The commands the menu lists for what is typed, best first, or null when the text is not a
 * command being looked for. A name that starts with the text beats a plugin command whose own
 * name does ("/deploy" finds "acme:deploy"), then a name that contains it, then a description.
 */
function slashMatches(commands, text) {
  const m = SLASH_QUERY_RE.exec(String(text || ''));
  if (!m) return null;
  const q = m[1].toLowerCase();
  const ranked = [];
  commands.forEach((c, i) => {
    const name = c.name.toLowerCase();
    const rank = !q || name.startsWith(q)
      ? 0
      : name.split(':').slice(1).some((part) => part.startsWith(q))
      ? 1
      : name.includes(q)
      ? 2
      : String(c.description || '').toLowerCase().includes(q)
      ? 3
      : -1;
    if (rank >= 0) ranked.push({ c, rank, i });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.i - b.i);
  return ranked.slice(0, SLASH_MAX).map((r) => r.c);
}

/** Enter on the highlighted command: finish its name first; send once the box already says it. */
function slashEnterAction(text, item) {
  return String(text || '').trim() === `/${item.name}` ? 'send' : 'complete';
}

function renderComposer(s) {
  const el = $('#f-composer');
  el.innerHTML = `
    <div id="term-input"></div>
    <div class="attach-tray" id="attach-tray" aria-label="ไฟล์แนบ"></div>
    <div class="composer-box">
      <button class="attach-btn" id="attach-btn" ${act('pickFiles')} aria-label="แนบไฟล์หรือรูป" title="แนบไฟล์หรือรูป (วางภาพด้วย Ctrl+V หรือลากไฟล์มาวางได้)">${icon('paperclip', 19)}</button>
      <input type="file" id="attach-input" multiple hidden />
      <label class="sr-only" for="cmd-input">สั่งงานห้องนี้</label>
      <div class="slash-menu" id="slash-menu" role="listbox" aria-label="คำสั่ง /" hidden></div>
      <textarea id="cmd-input" rows="1" role="combobox" aria-autocomplete="list" aria-controls="slash-menu" aria-expanded="false" placeholder="สั่งงานห้องนี้ (พิมพ์ / เพื่อดูคำสั่ง, Enter ส่ง, Shift+Enter ขึ้นบรรทัดใหม่)"></textarea>
      <button class="send" id="send-btn" ${act('submitCommand')} aria-label="ส่ง" title="ส่ง (Enter)">${icon('send', 18)}</button>
    </div>
    <div class="composer-row" id="composer-row"></div>`;
  const ta = $('#cmd-input');
  ta.value = drafts.get(s.id) || '';
  autosize(ta);
  slash.open = false;
  ta.addEventListener('input', () => {
    drafts.set(mountedFocusId, ta.value);
    autosize(ta);
    updateSlash(ta);
  });
  ta.addEventListener('blur', closeSlash);
  // mousedown, not click: the box keeps its focus (a blur would close the menu first).
  $('#slash-menu').addEventListener('mousedown', (e) => {
    const row = e.target.closest('.slash-item');
    if (!row) return;
    e.preventDefault();
    applySlash(slash.items[Number(row.dataset.i)]);
  });
  ta.addEventListener('keydown', (e) => {
    if (slashKey(e, ta)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      Actions.submitCommand();
    }
  });
  // A screenshot or a copied image/file pasted into the box becomes an attachment.
  ta.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    const files = dt ? [...dt.files] : [];
    if (!files.length) return;
    if (!(dt.getData('text/plain') || '').trim()) e.preventDefault();
    addAttachments(mountedFocusId, files);
  });
  $('#attach-input').addEventListener('change', (e) => {
    addAttachments(mountedFocusId, [...e.target.files]);
    e.target.value = '';
  });
  // Files dragged from Explorer or a browser onto the composer.
  const hasFiles = (e) => [...(e.dataTransfer ? e.dataTransfer.types : [])].includes('Files');
  el.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || ta.disabled) return;
    e.preventDefault();
    el.classList.add('is-drop');
  });
  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) el.classList.remove('is-drop');
  });
  el.addEventListener('drop', (e) => {
    el.classList.remove('is-drop');
    if (!hasFiles(e) || ta.disabled) return;
    e.preventDefault();
    addAttachments(mountedFocusId, [...e.dataTransfer.files]);
  });
  renderAttachTray(s.id);
}

/* ---------- Slash menu ---------- */
// Typing "/" in the composer lists the room's commands, coloured by group (see src/slash-commands.js).
const slash = { open: false, items: [], index: 0, groups: {} };
const slashCache = new Map(); // room id -> { at, commands }
const SLASH_TTL_MS = 30000;

function loadSlashCommands(sessionId) {
  const hit = slashCache.get(sessionId);
  if (hit && Date.now() - hit.at < SLASH_TTL_MS) return Promise.resolve(hit.commands);
  return getJson(`/api/slash-commands?sessionId=${encodeURIComponent(sessionId)}`).then((r) => {
    if (!r || !r.ok) return null;
    slash.groups = r.groups || {};
    slashCache.set(sessionId, { at: Date.now(), commands: r.commands });
    return r.commands;
  });
}

function closeSlash() {
  slash.open = false;
  const menu = $('#slash-menu');
  if (menu) {
    menu.hidden = true;
    menu.innerHTML = '';
  }
  const ta = $('#cmd-input');
  if (ta) {
    ta.setAttribute('aria-expanded', 'false');
    ta.removeAttribute('aria-activedescendant');
  }
}

async function updateSlash(ta) {
  const roomId = mountedFocusId;
  if (ta.disabled || !SLASH_QUERY_RE.test(ta.value)) return closeSlash();
  const commands = await loadSlashCommands(roomId);
  // The room or the text changed while the list was loading.
  if (!commands || mountedFocusId !== roomId || $('#cmd-input') !== ta) return;
  const items = slashMatches(commands, ta.value);
  if (!items || !items.length) return closeSlash();
  slash.items = items;
  slash.index = 0;
  slash.open = true;
  const typed = ta.value.slice(1);
  const menu = $('#slash-menu');
  menu.innerHTML = items
    .map((c, i) => {
      const hit = typed && c.name.toLowerCase().startsWith(typed.toLowerCase()) ? typed.length : 0;
      const name = `/<b>${escapeHtml(c.name.slice(0, hit))}</b>${escapeHtml(c.name.slice(hit))}`;
      const tag = (slash.groups[c.group] && slash.groups[c.group].label) || c.group;
      return `<button type="button" class="slash-item sg-${escapeHtml(c.group)}" role="option" id="slash-opt-${i}" data-i="${i}" aria-selected="false" tabindex="-1">
        <span class="slash-name">${name}</span>
        <span class="slash-desc">${escapeHtml(c.description || '')}</span>
        <span class="slash-tag">${escapeHtml(tag)}</span>
      </button>`;
    })
    .join('');
  menu.hidden = false;
  menu.scrollTop = 0;
  ta.setAttribute('aria-expanded', 'true');
  highlightSlash(0);
}

function highlightSlash(index) {
  const menu = $('#slash-menu');
  const ta = $('#cmd-input');
  if (!menu || !slash.items.length) return;
  slash.index = (index + slash.items.length) % slash.items.length;
  menu.querySelectorAll('.slash-item').forEach((el, i) => el.setAttribute('aria-selected', String(i === slash.index)));
  const cur = $(`#slash-opt-${slash.index}`);
  if (cur) cur.scrollIntoView({ block: 'nearest' });
  if (ta) ta.setAttribute('aria-activedescendant', `slash-opt-${slash.index}`);
}

function applySlash(item) {
  const ta = $('#cmd-input');
  if (!ta || !item) return;
  ta.value = `/${item.name} `;
  drafts.set(mountedFocusId, ta.value);
  autosize(ta);
  closeSlash();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

/** Keys while the menu is open. Returns true when it took the key. */
function slashKey(e, ta) {
  if (!slash.open) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    highlightSlash(slash.index + (e.key === 'ArrowDown' ? 1 : -1));
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation(); // closes the menu, not the expanded room behind it
    closeSlash();
    return true;
  }
  const item = slash.items[slash.index];
  const plainEnter = e.key === 'Enter' && !e.shiftKey && !e.isComposing;
  if (item && ((e.key === 'Tab' && !e.shiftKey) || (plainEnter && slashEnterAction(ta.value, item) === 'complete'))) {
    e.preventDefault();
    applySlash(item);
    return true;
  }
  return false;
}

/* ---------- Composer attachments ---------- */
// Files wait here per room until the message is sent. Each uploads as soon as it is added
// (the server stores it outside the repository); the message then carries the file paths.
const attachments = new Map(); // room id -> [{ id, name, size, isImage, status, path, preview, error, done }]
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
const MAX_ATTACH_FILES = 10;

function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function attachName(file) {
  // Screenshots arrive from the clipboard as "image.png"; give them a findable name.
  if (!file.name || /^image\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name)) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    return `screenshot-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`;
  }
  return file.name;
}

function addAttachments(sessionId, files) {
  if (!sessionId || !files.length) return;
  const list = attachments.get(sessionId) || [];
  attachments.set(sessionId, list);
  for (const file of files) {
    if (list.length >= MAX_ATTACH_FILES) {
      toast(`แนบได้ครั้งละไม่เกิน ${MAX_ATTACH_FILES} ไฟล์`, 'warn');
      break;
    }
    if (file.size > MAX_ATTACH_BYTES) {
      toast(`${file.name || 'ไฟล์'} ใหญ่เกิน 20 MB`, 'warn');
      continue;
    }
    if (file.size === 0) continue; // folders and empty files
    const isImage = /^image\//.test(file.type);
    const item = {
      id: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: attachName(file),
      size: file.size,
      isImage,
      status: 'uploading',
      path: null,
      error: '',
      preview: isImage ? URL.createObjectURL(file) : null,
    };
    item.done = uploadAttachment(sessionId, item, file);
    list.push(item);
  }
  renderAttachTray(sessionId);
}

async function uploadAttachment(sessionId, item, file) {
  try {
    const res = await apiFetch(
      `/api/session/attachment?sessionId=${encodeURIComponent(sessionId)}&name=${encodeURIComponent(item.name)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }
    );
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (!res.ok || data.ok === false || !data.path) throw new Error(data.error || `HTTP ${res.status}`);
    item.status = 'ready';
    item.path = data.path;
  } catch (err) {
    item.status = 'error';
    item.error = String(err.message || err);
  }
  if (mountedFocusId === sessionId) renderAttachTray(sessionId);
}

function clearAttachments(sessionId) {
  for (const a of attachments.get(sessionId) || []) if (a.preview) URL.revokeObjectURL(a.preview);
  attachments.delete(sessionId);
  if (mountedFocusId === sessionId) renderAttachTray(sessionId);
}

function renderAttachTray(sessionId) {
  const tray = $('#attach-tray');
  if (!tray) return;
  const list = attachments.get(sessionId) || [];
  setHTML(
    tray,
    list
      .map((a) => {
        const sub = a.status === 'uploading' ? 'กำลังอัปโหลด…' : a.status === 'error' ? `อัปโหลดไม่สำเร็จ: ${a.error}` : formatBytes(a.size);
        return `
        <div class="attach-chip is-${a.status}" title="${escapeHtml(a.status === 'ready' ? a.path : a.name)}">
          ${a.preview ? `<img class="attach-thumb" src="${escapeHtml(a.preview)}" alt="" />` : `<span class="attach-icon">${icon('file', 17)}</span>`}
          <span class="attach-meta"><span class="attach-name">${escapeHtml(a.name)}</span><span class="attach-sub">${escapeHtml(sub)}</span></span>
          <button class="attach-x" ${act('removeAttachment', sessionId, a.id)} aria-label="เอา ${escapeHtml(a.name)} ออก" title="เอาออก">${icon('x', 13)}</button>
        </div>`;
      })
      .join('')
  );
}

/** The message Claude receives: the text, then one absolute path per line for it to open. */
function messageWithAttachments(text, files) {
  if (!files.length) return text;
  const lead = text || (files.every((f) => f.isImage) ? 'ช่วยดูรูปที่แนบมา' : 'ช่วยดูไฟล์ที่แนบมา');
  return `${lead}\n\nไฟล์แนบ (${files.length}):\n${files.map((f) => `- ${f.path}`).join('\n')}`;
}

function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
}

function updateComposerState(s) {
  const history = s.lifecycle === 'history';
  // During a usage hold new prompts wait for the reset; approvals and keys still work.
  const held = Boolean(appState.usageGuard && appState.usageGuard.hold);
  // A closed room only takes prompts through the background (`claude --resume`) path.
  const closed = history && !ui.headless;
  const ta = $('#cmd-input');
  const send = $('#send-btn');
  const box = $('#f-composer .composer-box');
  if (box) {
    box.classList.toggle('is-held', held);
    box.classList.toggle('is-closed', closed && !held);
  }
  if (ta) {
    ta.disabled = closed;
    ta.placeholder = held
      ? 'พักรอ usage reset อยู่ พิมพ์เก็บไว้ได้ จะส่งได้หลัง reset หรือกด "ทำต่อเลย"'
      : closed
      ? 'ห้องนี้ปิดแล้ว กด "เปิดต่อ" หรือเปิดโหมดพื้นหลังเพื่อสั่งงาน'
      : 'สั่งงานห้องนี้ (พิมพ์ / เพื่อดูคำสั่ง, Enter ส่ง, Shift+Enter ขึ้นบรรทัดใหม่)';
  }
  const attachBtn = $('#attach-btn');
  if (attachBtn) attachBtn.disabled = closed;
  // A pending "replace or append?" question goes away once the box is empty again.
  if (ui.pendingSend && ui.pendingSend.id === s.id && !(s.terminalInput && s.terminalInput.text)) {
    const pending = ui.pendingSend;
    ui.pendingSend = null;
    sendCommand(s.id, pending.text, false).then((sent) => sent && pending.onSent && pending.onSent());
  }
  setHTML($('#term-input'), termInputHtml(s));
  // The notice takes height from the output: keep a reader who was at the bottom there.
  const out = $('#f-out');
  const keep = scrollState.get(s.id);
  if (out && (!keep || keep.stick)) out.scrollTop = out.scrollHeight;
  if (send) {
    send.disabled = held || closed;
    send.title = held ? 'พักรอ usage reset อยู่' : closed ? 'ห้องนี้ปิดแล้ว' : 'ส่ง (Enter)';
  }
  const quickOff = closed ? 'disabled' : '';
  setHTML(
    $('#composer-row'),
    `
    ${held ? `<span class="chip is-held-note">${icon('pauseCircle', 14)}คำสั่งใหม่พักไว้ถึง ${escapeHtml(clock(appState.usageGuard.resetAt))}</span>` : `
    <button class="chip" ${act('quick', 'รันชุดทดสอบ (test) แล้วสรุปผลสั้นๆ')} title="ส่ง: รันชุดทดสอบแล้วสรุปผล" ${quickOff}>${icon('flask', 14)}Run tests</button>
    <button class="chip" ${act('quick', 'สรุปสิ่งที่แก้ไขไปทั้งหมด พร้อมตรวจ git status')} title="ส่ง: สรุปสิ่งที่แก้ไขทั้งหมด" ${quickOff}>${icon('summary', 14)}สรุปงาน</button>`}
    ${
      // Approval keys live on the prompt card only; here the one key that matters is stopping a running turn.
      !history && s.status === 'working'
        ? `<button class="chip" ${act('sendKey', s.id, 'esc')} title="ส่งปุ่ม Esc เข้า terminal เพื่อหยุด Claude">${icon('pauseCircle', 14)}หยุด (Esc)</button>`
        : ''
    }
    <button class="chip toggle-chip" style="margin-left:auto" ${act('toggleHeadless')} aria-pressed="${ui.headless}" title="ส่งผ่าน claude --resume ในพื้นหลัง ใช้ได้แม้ปิด terminal แล้ว">${icon('cloud', 14)}พื้นหลัง</button>`
  );
}

/**
 * Text left unsent in the terminal's own input box (typed there, or a dashboard message that
 * never went through). Anything typed next would be appended to it, so it is shown, and a send
 * while it is there asks first.
 */
function termInputHtml(s) {
  const ti = s.terminalInput;
  if (!ti || !ti.text || s.lifecycle === 'history') return '';
  const confirming = ui.pendingSend && ui.pendingSend.id === s.id;
  const actions = confirming
    ? `<span class="term-input-q">ข้อความใหม่จะไปต่อท้ายข้อความนี้ ต้องการแบบไหน</span>
       <button class="btn btn-attn btn-sm" ${act('confirmSend', 'replace')}>ลบของเดิมแล้วส่งข้อความใหม่</button>
       <button class="btn btn-sm" ${act('confirmSend', 'merge')}>ส่งรวมกัน</button>
       <button class="btn btn-ghost btn-sm" ${act('confirmSend', 'cancel')}>ยกเลิก</button>`
    : `<button class="btn btn-sm" ${act('sendKey', s.id, 'enter')}>${icon('send', 14)}ส่งข้อความนี้</button>
       ${ti.exact ? `<button class="btn btn-sm" ${act('editTerminalInput', s.id)}>${icon('edit', 14)}ย้ายมาแก้ในนี้</button>` : ''}
       <button class="btn btn-ghost btn-sm" ${act('clearTerminalInput', s.id)}>${icon('trash', 14)}ลบทิ้ง</button>`;
  // The console cannot hand over Thai letters with marks above or below them (they read as
  // U+FFFD), so text the dashboard does not know exactly is only shown when it reads cleanly.
  const readable = ti.exact || (ti.text.includes('�') ? null : ti.text);
  return `
    <div class="notice is-attn term-input ${confirming ? 'is-confirm' : ''}" role="status">${icon('terminal', 18)}
      <div class="notice-text">
        <span>${readable ? 'ข้อความค้างอยู่ในช่องพิมพ์ของ terminal (ยังไม่ได้ส่ง)' : 'มีข้อความที่พิมพ์ค้างไว้ในหน้าต่าง terminal (ยังไม่ได้ส่ง)'}</span>
        ${readable ? `<span class="term-input-text">${escapeHtml(readable)}</span>` : '<span class="notice-sub">ดูข้อความได้ที่หน้าต่าง terminal ของห้องนี้</span>'}
        <div class="term-input-actions">${actions}</div>
      </div>
    </div>`;
}

/** Sends from the dashboard, but never silently appends to text left in the terminal's box. */
async function guardedSend(s, text, onSent) {
  if (s.terminalInput && s.terminalInput.text && s.lifecycle !== 'history' && !ui.headless) {
    ui.pendingSend = { id: s.id, text, onSent };
    updateComposerState(s);
    return false;
  }
  const sent = await sendCommand(s.id, text, false);
  if (sent && onSent) onSent();
  return sent;
}

function saveDraft() {
  const ta = $('#cmd-input');
  if (ta && mountedFocusId) drafts.set(mountedFocusId, ta.value);
}

/* ---------- Inspector ---------- */
function renderStrip() {
  const s = selected();
  const fileCount = s ? Math.max(Number(s.dirtyFiles || 0), (s.modifiedFiles || []).length, files.sessionId === s.id ? files.list.length : 0) : 0;
  // The count that matters is how many are running; the panel lists the rest.
  const running = s ? (s.subAgents || []).filter((a) => a && a.state === 'working').length : 0;
  const agents = running || (s ? (s.subAgents || []).length : 0);
  const turns = s ? (s.taskHistory || []).length : 0;
  const btn = (key, ic, label, badge) => `
    <button class="strip-btn" ${act('togglePanel', key)} aria-pressed="${ui.panel === key}" title="${escapeHtml(label)}" ${s || key === 'usage' ? '' : 'disabled'}>
      ${icon(ic, 19)}<span>${escapeHtml(label)}</span>${badge ? `<span class="badge">${escapeHtml(badge)}</span>` : ''}
    </button>`;
  setHTML(
    $('#strip'),
    btn('files', 'fileDiff', 'ไฟล์', fileCount || '') +
      btn('agents', 'agents', 'Agents', agents || '') +
      btn('history', 'clock', 'ประวัติ', turns || '') +
      btn('usage', 'gauge', 'Usage', '')
  );
}

function renderPanel() {
  const panel = $('#panel');
  const s = selected();
  // Usage is plan-wide, so its panel opens with or without a room. The room modal holds the panel too.
  if (!ui.panel || (ui.view !== 'focus' && !ui.modalId) || (!s && ui.panel !== 'usage')) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const titles = { files: 'ไฟล์ที่แก้ไข', agents: 'Sub-agents', history: 'ประวัติคำสั่ง', usage: 'Usage' };
  let body = '';
  let tools = '';
  if (ui.panel === 'files') {
    maybeLoadFiles(s);
    body = filesPanelHtml(s);
    tools = `<button class="icon-btn icon-btn-sm" ${act('reloadFiles')} aria-label="โหลดใหม่" title="โหลดรายการไฟล์ใหม่">${icon('refresh', 15)}</button>`;
  } else if (ui.panel === 'agents') body = agentsPanelHtml(s);
  else if (ui.panel === 'history') body = historyPanelHtml(s);
  else if (ui.panel === 'usage') body = usagePanelHtml();

  setHTML(
    panel,
    `<div class="panel-head"><h2>${escapeHtml(titles[ui.panel])}</h2>${tools}
       <button class="icon-btn icon-btn-sm" ${act('togglePanel', ui.panel)} aria-label="ปิด" title="ปิด (Esc)">${icon('x', 15)}</button></div>
     <div class="panel-body">${body}</div>`
  );
}

function fileStatus(code) {
  const c = String(code || '').trim();
  if (c === '??') return { cls: 'U', label: 'U', text: 'ไฟล์ใหม่ (ยังไม่ track)' };
  if (c.includes('A')) return { cls: 'A', label: 'A', text: 'เพิ่มใหม่' };
  if (c.includes('D')) return { cls: 'D', label: 'D', text: 'ลบ' };
  if (c.includes('R')) return { cls: 'M', label: 'R', text: 'เปลี่ยนชื่อ' };
  if (c === 'Touched') return { cls: 'T', label: '•', text: 'Claude แตะไฟล์นี้ (ไม่มี diff)' };
  return { cls: 'M', label: 'M', text: 'แก้ไข' };
}

function fileRowHtml(s, f, current = false) {
  const st = fileStatus(f.status);
  const parts = String(f.path).split('/');
  const name = parts.pop();
  let dir = parts.join('/');
  // Keep the end of long folder paths, which is the part that tells files apart.
  if (dir.length > 42) dir = `…${dir.slice(-40)}`;
  return `
    <button class="file-row" ${act('openIde', s.id, f.path)} aria-current="${current}" title="${escapeHtml(f.path)} · ${escapeHtml(st.text)}">
      <span class="fstat ${st.cls}">${st.label}</span>
      <span class="fname"><b>${escapeHtml(name)}</b>${dir ? `<span>${escapeHtml(dir)}</span>` : ''}</span>
      <span class="delta">${f.additions ? `<span class="a">+${f.additions}</span>` : ''}${f.deletions ? `<span class="d">−${f.deletions}</span>` : ''}</span>
    </button>`;
}

function filesPanelHtml(s) {
  if (files.sessionId !== s.id || (files.loading && !files.list.length)) {
    return `<div class="panel-empty">กำลังโหลดรายการไฟล์</div>`;
  }
  if (files.error) return `<div class="panel-empty">โหลดไฟล์ไม่สำเร็จ: ${escapeHtml(files.error)}</div>`;
  if (!files.list.length) {
    return `<div class="panel-empty">ไม่มีไฟล์ที่แก้ไขใน working tree</div>
      <div style="display:flex; justify-content:center"><button class="btn btn-sm" ${act('openInVsCode', s.id, '', 1)}>${icon('editor', 14)}เปิดโฟลเดอร์ใน VS Code</button></div>`;
  }
  const add = files.list.reduce((n, f) => n + (f.additions || 0), 0);
  const del = files.list.reduce((n, f) => n + (f.deletions || 0), 0);
  return `
    <div class="panel-section" style="padding-bottom:4px">
      <h3>${files.list.length} ไฟล์ <span class="aside delta"><span class="a">+${add}</span><span class="d">−${del}</span></span></h3>
    </div>
    ${files.list.map((f) => fileRowHtml(s, f)).join('')}
    <div style="padding:12px 8px"><button class="btn btn-sm" ${act('openInVsCode', s.id, '', 1)}>${icon('editor', 14)}เปิดทั้งโฟลเดอร์ใน VS Code</button></div>`;
}

function agentsPanelHtml(s) {
  const subs = s.subAgents || [];
  if (!subs.length) return `<div class="panel-empty">ยังไม่มี sub-agent ในรอบนี้</div>`;
  const look = {
    working: { st: 's-work', g: 'spinner' },
    waiting: { st: 's-attn', g: 'alert' },
    stale: { st: 's-hold', g: 'alert' },
  };
  return subs
    .map((a) => {
      const { st, g } = look[a.state] || { st: 's-done', g: 'checkCircle' };
      // When it started, and for one that has ended, when it did.
      const when =
        a.state === 'working'
          ? a.startedAt
            ? `เริ่ม ${clock(a.startedAt)} · ${relTime(a.startedAt)}`
            : ''
          : a.completedAt
          ? `เสร็จ ${clock(a.completedAt)}`
          : a.state === 'stale'
          ? `เงียบไปตั้งแต่ ${clock(a.lastActivityAt)}`
          : '';
      const sub = [when, a.branch].filter(Boolean).join(' · ');
      return `<div class="agent-row"><span class="avatar ${st}">${icon(g, 16)}</span>
        <div style="min-width:0"><b>${escapeHtml(a.name)}</b><span>${escapeHtml(sub || a.role || '')}</span></div>
        <span class="chip mono">${escapeHtml(a.tool || '')}</span></div>`;
    })
    .join('');
}

function historyPanelHtml(s) {
  const turns = s.taskHistory || [];
  if (!turns.length) return `<div class="panel-empty">ยังไม่มีประวัติคำสั่งในห้องนี้</div>`;
  return turns
    .map(
      (t) => `<div class="turn">
        <div class="turn-goal"><span>${escapeHtml(plainText(t.goal))}</span><time>${escapeHtml(relTime(t.timestamp))}</time></div>
        ${t.tldr ? `<div class="turn-tldr">${formatInline(escapeHtml(t.tldr))}</div>` : ''}
      </div>`
    )
    .join('');
}

/** One usage window of the latest check as a labelled meter row (week and per-model limits). */
function quotaRowHtml(label, win, threshold) {
  if (!win) return '';
  const past = win.resetsAt && new Date(win.resetsAt).getTime() <= Date.now();
  const remaining = past ? null : Number(win.remainingPct);
  return `
    <div class="quota-row">
      <div class="quota-row-head"><span>${escapeHtml(label)}</span><b>${remaining === null ? '—' : `${escapeHtml(remaining)}%`}<small>${remaining === null ? 'reset แล้ว' : 'คงเหลือ'}</small></b></div>
      <span class="bar wide-bar ${remainingCls(remaining, threshold)}" aria-hidden="true"><i style="width:${remaining ? Math.max(1, remaining) : 0}%"></i></span>
      <div class="quota-foot"><span>ใช้ไป ${escapeHtml(win.usedPct)}%</span><span title="${escapeHtml(win.resetsText || '')}">reset ${escapeHtml(resetLabel(win.resetsAt))}</span></div>
    </div>`;
}

/**
 * The Usage panel: plan usage as a whole (no per-room numbers). It shows the latest check, which
 * runs only when "เช็คตอนนี้" is pressed, and the auto-pause settings that act on it.
 */
function usagePanelHtml() {
  const u = appState.usageGuard || {};
  const c = u.lastCheck;
  const threshold = Number(u.autoPauseThresholdPct || 8);
  const busy = usageCheck.loading || u.checking;
  const checkBtn = `<button class="btn btn-sm" ${act('checkUsage')} ${busy ? 'disabled aria-busy="true"' : ''}>${icon(busy ? 'spinner' : 'refresh', 14)}${busy ? 'กำลังเช็ค…' : 'เช็คตอนนี้'}</button>`;

  let plan;
  if (!c) {
    plan = `
      <div class="quota-empty">
        <b>ยังไม่ได้เช็ค</b>
        <p class="help">กด "เช็คตอนนี้" เพื่อดู usage ที่เหลือของแพลน ทั้งรอบ 5 ชม. และรอบสัปดาห์</p>
      </div>`;
  } else {
    const sw = c.session;
    const remaining = u.stale || !sw ? null : Number(sw.remainingPct);
    const session = sw
      ? `
      <div class="quota-label">รอบ 5 ชม.</div>
      <div class="quota-line"><span class="big">${remaining === null ? '—' : `${escapeHtml(remaining)}%`}</span><span class="of">${
        remaining === null ? 'รอบที่เช็คไว้ reset แล้ว เช็คใหม่เพื่อดูรอบปัจจุบัน' : `คงเหลือ · ใช้ไป ${escapeHtml(sw.usedPct)}%`
      }</span></div>
      <span class="bar wide-bar ${remainingCls(remaining, threshold)}" aria-hidden="true"><i style="width:${remaining ? Math.max(1, remaining) : 0}%"></i><span class="bar-mark" style="left:${threshold}%"></span></span>
      <div class="quota-foot"><span title="${escapeHtml(sw.resetsText || '')}">reset ${escapeHtml(resetLabel(sw.resetsAt))}</span><span>${remaining === null ? '' : escapeHtml(until(sw.resetsAt))}</span></div>`
      : `<div class="quota-empty"><p class="help">อ่านรอบ 5 ชม. จากหน้าจอไม่ได้ในครั้งนี้</p></div>`;
    plan = `
      ${session}
      ${quotaRowHtml('รอบสัปดาห์ · ทุก model', c.week, threshold)}
      ${(c.models || []).map((m) => quotaRowHtml(`รอบสัปดาห์ · ${m.name}`, m, threshold)).join('')}
      <p class="quota-meta">เช็คเมื่อ ${escapeHtml(clock(c.checkedAt))} (${escapeHtml(agoText(c.checkedAt))}) ผ่านห้อง <b>${escapeHtml(c.room || '-')}</b>${c.partial ? ' · บางส่วนอยู่นอกหน้าจอ terminal จึงอ่านไม่ครบ' : ''}</p>`;
  }

  const simulated =
    u.source === 'simulated'
      ? `<p class="quota-sim">${icon('info', 14)}<span>กำลังทดสอบการพักด้วยค่าจำลอง: คงเหลือ ${escapeHtml(u.remainingPct)}% จนกว่าจะกด "ทำต่อเลย"${c ? ' ตัวเลขด้านล่างคือผลเช็คจริงล่าสุด' : ''}</span></p>`
      : '';

  return `
    <section class="panel-section">
      <h3>${icon('gauge', 15)}Plan usage<span class="aside">${u.source === 'simulated' ? 'ค่าจำลอง' : c ? escapeHtml(agoText(c.checkedAt, 'เช็ค')) : ''}</span></h3>
      ${simulated}
      ${plan}
      <div class="actions-row">${checkBtn}</div>
      <p class="help" style="margin-top:8px">พิมพ์ /usage ใน Claude Code ที่ว่างอยู่หนึ่งห้อง อ่านตัวเลข แล้วกด Esc ปิดให้เอง ไม่ใช้ token และไม่ดึงซ้ำเองอัตโนมัติ</p>
    </section>

    <section class="panel-section">
      <h3>${icon('pauseCircle', 15)}พักงานอัตโนมัติ
        <span class="aside"><button class="switch" role="switch" aria-checked="${u.enabled !== false}" aria-label="เปิดใช้การพักงานอัตโนมัติ" ${act('toggleGuard', u.enabled === false)}></button></span></h3>
      <p class="help">ใช้ผลเช็คล่าสุด: ถ้ารอบ 5 ชม. เหลือน้อยกว่า ${threshold}% ระบบจะบันทึก checkpoint ทุกห้อง ปล่อยให้ step ที่กำลังทำจบก่อน แล้วพักคำสั่งใหม่ไว้จนถึงเวลา reset จากนั้นสั่งให้ห้องที่งานค้างทำต่อเอง ระบบไม่เช็คให้เอง จึงควรกดเช็คเมื่อใช้งานหนัก</p>
      <label class="field">พักเมื่อเหลือน้อยกว่า (%)
        <input type="number" min="1" max="50" step="1" value="${threshold}" data-change-act="setThreshold" /></label>
      <div class="actions-row">
        ${
          u.hold
            ? `<button class="btn btn-hold btn-sm" ${act('resumeNow')}>${icon('play', 14)}ทำต่อเลย</button>`
            : `<button class="btn btn-ghost btn-sm" ${act('simulateHold')} title="จำลองว่า usage เหลือ 6.5% เพื่อดูการพักงาน">ทดสอบการพัก</button>`
        }
      </div>
    </section>`;
}

/* ---------- Files & IDE ---------- */
function filesSignature(s) {
  return `${s.id}|${s.dirtyFiles || 0}|${(s.modifiedFiles || []).length}`;
}

function maybeLoadFiles(s) {
  if (files.loading) return;
  if (files.sessionId === s.id && files.signature === filesSignature(s)) return;
  loadFiles(s.id);
}

async function loadFiles(sessionId) {
  const s = appState.sessions.find((x) => x.id === sessionId);
  files.loading = true;
  if (files.sessionId !== sessionId) files.list = [];
  files.sessionId = sessionId;
  files.error = null;
  try {
    const res = await apiFetch(`/api/session/files?sessionId=${encodeURIComponent(sessionId)}`);
    const data = await res.json();
    if (data.ok) files.list = data.files || [];
    else files.error = data.error || 'error';
  } catch (err) {
    files.error = err.message;
  }
  files.loading = false;
  files.signature = s ? filesSignature(s) : '';
  renderPanel();
  renderStrip();
  if (ide.open) renderIde();
}

function parseUnifiedDiff(text) {
  const rows = [];
  let oldN = 0;
  let newN = 0;
  let inHunk = false;
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (m) {
        oldN = Number(m[1]);
        newN = Number(m[2]);
        inHunk = true;
        rows.push({ type: 'hunk', text: line });
      }
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('diff --git')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+')) rows.push({ type: 'add', newN: newN++, text: line.slice(1) });
    else if (line.startsWith('-')) rows.push({ type: 'del', oldN: oldN++, text: line.slice(1) });
    else rows.push({ type: 'ctx', oldN: oldN++, newN: newN++, text: line.slice(1) });
  }
  if (rows.length && rows[rows.length - 1].type === 'ctx' && rows[rows.length - 1].text === '') rows.pop();
  return rows;
}

function lnButton(sessionId, path, n) {
  if (!n) return '';
  return `<button ${act('openInVsCode', sessionId, path, n)} title="เปิดบรรทัด ${n} ใน VS Code">${n}</button>`;
}

function ideCodeHtml() {
  const d = ide.detail;
  if (ide.loading && !d) return `<div class="code-msg">กำลังโหลดไฟล์</div>`;
  if (!d) return `<div class="code-msg">เลือกไฟล์ทางซ้ายเพื่อดู</div>`;
  if (!d.ok) return `<div class="code-msg">เปิดไฟล์ไม่ได้: ${escapeHtml(d.error || '')}</div>`;
  const sid = ide.sessionId;
  const path = ide.path;

  if (ide.mode === 'diff') {
    const rows = parseUnifiedDiff(d.diff);
    if (!rows.length) {
      return `<div class="code-msg">${d.exists ? 'ไฟล์นี้ไม่มี diff เทียบกับ HEAD (อาจเป็นไฟล์ใหม่ที่ยังไม่ track)' : 'ไฟล์ถูกลบไปแล้ว'}<br /><br />
        ${d.exists ? `<button class="btn btn-sm" ${act('setIdeMode', 'source')}>${icon('code', 14)}ดู source</button>` : ''}</div>`;
    }
    return `<table><tbody>${rows
      .map((r) => {
        if (r.type === 'hunk') return `<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="src">${escapeHtml(r.text)}</td></tr>`;
        return `<tr class="${r.type}"><td class="ln">${r.oldN || ''}</td><td class="ln">${lnButton(sid, path, r.newN)}</td><td class="src">${escapeHtml(r.text)}</td></tr>`;
      })
      .join('')}</tbody></table>`;
  }

  if (!d.exists) return `<div class="code-msg">ไฟล์ถูกลบไปแล้ว ดูได้เฉพาะ diff</div>`;
  const changed = new Set(parseUnifiedDiff(d.diff).filter((r) => r.type === 'add').map((r) => r.newN));
  const f = files.list.find((x) => x.path === path);
  const allNew = f && String(f.status).trim() === '??';
  const lines = String(d.content || '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return `<table><tbody>${lines
    .map((l, i) => {
      const n = i + 1;
      return `<tr class="${allNew || changed.has(n) ? 'changed' : ''}"><td class="ln">${lnButton(sid, path, n)}</td><td class="src">${escapeHtml(l)}</td></tr>`;
    })
    .join('')}</tbody></table>${d.truncated ? `<div class="code-msg">แสดง 120 KB แรกเท่านั้น เปิดใน VS Code เพื่อดูทั้งไฟล์</div>` : ''}`;
}

function renderIde() {
  const el = $('#ide');
  if (!ide.open) {
    el.hidden = true;
    return;
  }
  const s = appState.sessions.find((x) => x.id === ide.sessionId);
  el.hidden = false;
  const f = files.list.find((x) => x.path === ide.path);
  const parts = String(ide.path || '').split('/');
  const name = parts.pop() || '';
  const dir = parts.join('/');
  el.innerHTML = `
    <div class="ide-bar">
      <div class="ide-crumb">${icon('folder', 15)}<span>${escapeHtml(s ? s.room : '')}${dir ? ` / ${escapeHtml(dir)}` : ''}</span><span>/</span><b>${escapeHtml(name)}</b></div>
      <div class="ide-spacer"></div>
      ${ide.path ? `<button class="btn btn-sm" ${act('openInVsCode', ide.sessionId, ide.path, 1)}>${icon('editor', 14)}เปิดใน VS Code</button>` : ''}
      <button class="icon-btn" ${act('closeIde')} aria-label="ปิด" title="ปิด (Esc)">${icon('x', 17)}</button>
    </div>
    <div class="ide-body">
      <nav class="ide-files" aria-label="ไฟล์ที่แก้ไข">
        <div class="group-head" style="padding-top:4px">ไฟล์ที่แก้ไข <span class="count">${files.list.length}</span></div>
        ${files.list.map((x) => fileRowHtml(s || { id: ide.sessionId }, x, x.path === ide.path)).join('') || '<div class="panel-empty">ไม่มีไฟล์</div>'}
      </nav>
      <div class="ide-main">
        <div class="ide-tabs">
          <div class="seg" style="flex:0 0 auto" role="group" aria-label="มุมมองไฟล์">
            <button aria-pressed="${ide.mode === 'diff'}" ${act('setIdeMode', 'diff')}>${icon('fileDiff', 14)}Diff</button>
            <button aria-pressed="${ide.mode === 'source'}" ${act('setIdeMode', 'source')}>${icon('code', 14)}Source</button>
          </div>
          ${f ? `<span class="delta">${f.additions ? `<span class="a">+${f.additions}</span>` : ''}${f.deletions ? `<span class="d">−${f.deletions}</span>` : ''}</span>` : ''}
        </div>
        <div class="code" tabindex="0">${ideCodeHtml()}</div>
      </div>
    </div>`;
}

async function loadIdeDetail() {
  if (!ide.sessionId || !ide.path) return;
  ide.loading = true;
  ide.detail = null;
  renderIde();
  try {
    const res = await apiFetch(
      `/api/session/file-content?sessionId=${encodeURIComponent(ide.sessionId)}&file=${encodeURIComponent(ide.path)}`
    );
    ide.detail = await res.json();
    if (ide.detail.ok && !String(ide.detail.diff || '').trim() && ide.detail.exists) ide.mode = 'source';
  } catch (err) {
    ide.detail = { ok: false, error: err.message };
  }
  ide.loading = false;
  renderIde();
}

/* ---------- Room modal: rules (pure; test/room-modal.test.js runs this block in node) ---------- */
/**
 * The room the overview's modal shows, or null when the modal should close: the overview is no
 * longer on screen, or the room is gone, archived into history, or hidden by the filters.
 */
function roomModalRoom(view, modalId, sessions, isShown) {
  if (view !== 'grid' || !modalId) return null;
  const s = (sessions || []).find((x) => x.id === modalId);
  return s && s.lifecycle !== 'history' && isShown(s) ? s : null;
}

/**
 * What Esc closes, the topmost layer first. A panel stays open while the person types; the room
 * modal closes even then (the unsent text is kept as that room's draft).
 */
function escapeLayer({ dragging, viewer, popover, ide, expanded, panel, typing, roomModal, goraCard }) {
  if (dragging) return 'drag';
  if (viewer) return 'viewer';
  if (popover) return 'popover';
  if (ide) return 'ide';
  if (expanded) return 'expanded';
  if (panel && !typing) return 'panel';
  if (roomModal) return 'roomModal';
  if (goraCard) return 'goraCard';
  return null;
}

/* ---------- Room modal ---------- */
// A card on the overview opens its room in a modal over it, so nothing switches pages. The modal
// holds the Live page's own room view: #focus, #strip and #panel move into it while it is open and
// back after, so every control of a room works there and no second copy of their ids exists.
const roomModal = { el: null, scrim: null, home: [] };

function modalRoom() {
  return roomModalRoom(ui.view, ui.modalId, appState.sessions, matchesFilters);
}

/** Opens, keeps or closes the modal to match ui.modalId, and renders the room into it while open. */
function renderRoomModal() {
  const s = modalRoom();
  if (!s) ui.modalId = null;
  const inside = Boolean(roomModal.el) && $('#focus').parentElement === roomModal.el;
  if (s && !inside) mountRoomModal();
  else if (!s && inside) unmountRoomModal();
  if (s) renderFocus();
}

/** A moved node forgets its scroll position: the room view is rebuilt where it lands. */
function remountFocusOnMove() {
  saveDraft();
  mountedFocusId = null;
}

function mountRoomModal() {
  if (!roomModal.el) {
    const scrim = document.createElement('div');
    scrim.className = 'scrim is-room';
    scrim.setAttribute('data-act', 'closeRoomModal');
    scrim.setAttribute('aria-hidden', 'true');
    const el = document.createElement('div');
    el.id = 'room-modal';
    el.className = 'room-modal';
    el.tabIndex = -1;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'f-title');
    document.body.append(scrim, el);
    Object.assign(roomModal, { el, scrim });
  }
  remountFocusOnMove();
  const parts = ['#focus', '#strip', '#panel'].map((sel) => $(sel));
  roomModal.home = parts.map((node) => ({ node, parent: node.parentElement, next: node.nextSibling }));
  roomModal.el.append(...parts);
  roomModal.scrim.hidden = false;
  roomModal.el.hidden = false;
  // Everything behind the modal leaves the tab order and the screen reader's reach.
  $('.shell').inert = true;
}

function unmountRoomModal() {
  closePopover();
  if (ui.expanded) Actions.toggleExpand();
  remountFocusOnMove();
  for (const { node, parent, next } of roomModal.home) {
    parent.insertBefore(node, next && next.parentNode === parent ? next : null);
  }
  roomModal.home = [];
  roomModal.scrim.hidden = true;
  roomModal.el.hidden = true;
  $('.shell').inert = false;
}

/* ---------- Overview ---------- */
function renderOverview() {
  const el = $('#overview');
  if (ui.view !== 'grid') return;
  const list = appState.sessions.filter((s) => matchesFilters(s) && s.lifecycle !== 'history');

  // One line that answers "who needs me" before any card is read.
  const counts = { attn: 0, work: 0, hold: 0, rest: 0 };
  for (const s of list) {
    const k = roomState(s).key;
    counts[k in counts ? k : 'rest'] += 1;
  }
  const summary = [
    ['attn', 's-attn', 'รอคุณ'],
    ['work', 's-work', 'กำลังทำงาน'],
    ['hold', 's-hold', 'พักรอ reset'],
    ['rest', '', 'ว่าง / เสร็จแล้ว'],
  ]
    .filter(([k]) => k !== 'hold' || counts.hold)
    .map(([k, cls, label]) => `<span class="pill ${counts[k] ? cls : ''}"><b class="num">${counts[k]}</b>${escapeHtml(label)}</span>`)
    .join('');
  const head = `<div class="ov-top"><h2 class="ov-title">ภาพรวมทุกห้อง</h2><div class="ov-summary" aria-label="สรุปสถานะ">${summary}</div></div>${hooksNoticeHtml()}`;
  if (!list.length) {
    setHTML(el, `${head}<div class="empty-list">ไม่มีห้องที่เปิดอยู่</div>`);
    return;
  }

  // Project lanes, densely packed; lanes holding a room that waits on you come first,
  // then the order the user dragged rooms into.
  const rank = { attn: 0, work: 1, hold: 2, done: 3, idle: 4, closed: 5 };
  const position = new Map(manualOrderIds().map((id, i) => [id, i]));
  const lanes = new Map();
  for (const s of list) {
    const k = s.project || 'General';
    if (!lanes.has(k)) lanes.set(k, []);
    lanes.get(k).push(s);
  }
  const ordered = [...lanes.entries()]
    .map(([name, items]) => {
      items.sort((a, b) => rank[roomState(a).key] - rank[roomState(b).key] || byManualOrder(a, b));
      const first = Math.min(...items.map((s) => position.get(s.id) ?? Infinity));
      return { name, items, best: rank[roomState(items[0]).key], first };
    })
    .sort((a, b) => a.best - b.best || a.first - b.first || a.name.localeCompare(b.name));
  const html = ordered
    .map(
      ({ name, items }) => `
      <section class="ov-lane" aria-label="${escapeHtml(name)}">
        <div class="ov-head">${icon('folder', 16)}<span class="ov-name">${escapeHtml(name)}</span><span class="count">${items.length}</span></div>
        <div class="ov-path mono" title="${escapeHtml(items[0].cwd || '')}">${escapeHtml(items[0].cwd || '')}</div>
        <div class="ov-stack">${items.map((s) => rcardHtml(s, false, '', 'openRoomModal')).join('')}</div>
      </section>`
    )
    .join('');
  setHTML(el, `${head}<div class="ov-lanes">${html}</div>`);
}

/* ---------- Popovers ---------- */
// What the open popover belongs to: it closes when its room or view is no longer on screen.
let popoverOwner = null;

function openPopover(anchor, html, kind, roomId = null) {
  const pop = $('#popover');
  pop.innerHTML = html;
  pop.hidden = false;
  popoverKind = kind;
  popoverOwner = { anchor, roomId, view: ui.view };
  // Measure at the left edge: where it last stood may have squeezed it against the screen's edge.
  pop.style.left = '0px';
  pop.style.top = '0px';
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  let left = Math.min(r.left, window.innerWidth - w - 12);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 12) top = Math.max(12, r.top - h - 6);
  pop.style.left = `${Math.max(12, left)}px`;
  pop.style.top = `${top}px`;
  const first = pop.querySelector('button, select, input');
  if (first) first.focus({ preventScroll: true });
}

/** Hides the popover and drops its markup, so no stale room actions stay in the page. */
function closePopover({ restoreFocus = false } = {}) {
  const pop = $('#popover');
  const owner = popoverOwner;
  const hadFocus = pop.contains(document.activeElement);
  pop.hidden = true;
  pop.innerHTML = '';
  popoverKind = null;
  popoverOwner = null;
  // Back to the chip or button that opened it (re-rendered meanwhile: its successor), when focus was inside.
  if (restoreFocus && hadFocus && owner && owner.anchor) {
    const act = owner.anchor.getAttribute('data-act');
    const anchor = owner.anchor.isConnected ? owner.anchor : act && document.querySelector(`[data-act="${act}"]`);
    if (anchor) anchor.focus({ preventScroll: true });
  }
}

/** A popover outlives neither its room (another one selected) nor its view. */
function closeStalePopover() {
  if (!popoverKind || !popoverOwner) return;
  if (popoverOwner.view !== ui.view || (popoverOwner.roomId && popoverOwner.roomId !== ui.selectedId)) closePopover();
}

// The current model and effort are marked (nothing while the room's model is still unknown).
// Claude Code saves a /model or /effort choice as the default for new sessions, so the popover
// says so before anything is sent.
function modelPopoverHtml(s) {
  const fam = modelFamily(s.model);
  const effort = knownEffort(s);
  return `
    <div class="pop-note" id="model-note">${icon('info', 15)}<span><b>ค่าที่เลือกจะเป็นค่าเริ่มต้นของ session ใหม่ด้วย</b>Claude Code จำ model และ effort ล่าสุดไว้ใช้กับทุก session ที่เปิดหลังจากนี้</span></div>
    <div class="pop-label" id="model-label">Model</div>
    <div role="group" aria-labelledby="model-label">${MODELS.map((m) => {
      const on = fam === m.family;
      return `<button class="pop-item pop-choice" aria-pressed="${on}" aria-describedby="model-note" ${act('setModel', s.id, m.value)}>${icon('spark', 15)}${escapeHtml(m.label)}
        <span class="desc">${escapeHtml(m.desc)}</span><span class="check">${on ? icon('check', 15) : ''}</span></button>`;
    }).join('')}</div>
    <div class="pop-sep"></div>
    <div class="pop-label" id="effort-label">Effort</div>
    <div class="pop-seg" role="group" aria-labelledby="effort-label">${EFFORTS.map(
      (e) => `<button aria-pressed="${effort === e}" aria-describedby="model-note" ${act('setEffort', s.id, e)}>${e}</button>`
    ).join('')}</div>
    <div class="pop-foot">ส่ง /model และ /effort เข้า terminal ของห้องนี้</div>`;
}

function morePopoverHtml(s) {
  const history = s.lifecycle === 'history';
  return `
    <button class="pop-item" ${act('resumeRoom', s.id)}>${icon('play', 15)}${history ? 'เปิดต่อใน Windows Terminal' : 'เปิด/กู้คืนใน Windows Terminal'}</button>
    <button class="pop-item" ${act('openEdit', s.id)}>${icon('edit', 15)}แก้ไขห้อง</button>
    <button class="pop-item" ${act('copyPath', s.id)}>${icon('copy', 15)}คัดลอก path</button>
    <div class="pop-sep"></div>
    ${
      history
        ? `<button class="pop-item is-danger" ${act('removeRoom', s.id)}>${icon('trash', 15)}ลบถาวร</button>`
        : `<button class="pop-item" ${act('archiveRoom', s.id)}>${icon('archive', 15)}เก็บเข้าประวัติ</button>`
    }`;
}

function filtersPopoverHtml() {
  const opt = (v, cur) => `<option value="${escapeHtml(v)}" ${cur === v ? 'selected' : ''}>${escapeHtml(v)}</option>`;
  return `
    <div class="pop-label">โปรเจกต์</div>
    <div style="padding:0 6px"><select class="pop-select" data-change-act="setProject" aria-label="โปรเจกต์">
      <option value="ALL">ทุกโปรเจกต์</option>${(appState.projects || []).map((p) => opt(p, ui.project)).join('')}</select></div>
    <div class="pop-label">หมวดหมู่</div>
    <div style="padding:0 6px"><select class="pop-select" data-change-act="setCategory" aria-label="หมวดหมู่">
      <option value="ALL">ทุกหมวดหมู่</option>${(appState.categories || []).map((c) => opt(c, ui.category)).join('')}</select></div>
    <div class="pop-sep"></div>
    <button class="pop-item" ${act('togglePinnedOnly')}>${icon('pin', 15)}เฉพาะที่ปักหมุด${ui.pinnedOnly ? `<span class="check">${icon('check', 15)}</span>` : ''}</button>
    ${ui.project !== 'ALL' || ui.category !== 'ALL' || ui.pinnedOnly ? `<button class="pop-item" ${act('clearFilters')}>${icon('x', 15)}ล้างตัวกรอง</button>` : ''}`;
}

/* ---------- Render root ---------- */
function renderAll() {
  ensureSelection();
  closeStalePopover();
  $('#work').classList.toggle('is-grid', ui.view === 'grid');
  $('#work').classList.toggle('is-auto', ui.view === 'automation');
  $('#work').classList.toggle('is-gora', ui.view === 'gora');
  $('#work').classList.toggle('is-search', ui.view === 'search');
  renderSidebar();
  renderHoldBanner();
  renderList();
  renderRoomModal(); // first: the room view must stand where it is shown before it renders
  if (ui.view === 'grid') renderOverview();
  else if (ui.view === 'automation') renderAutomation();
  else if (ui.view === 'gora') renderGora();
  else if (ui.view === 'search') renderSearch();
  else renderFocus();
  if (ui.view !== 'gora') goraShowPanel(false); // e.g. "เปิดแชทห้องนี้" from an open card
  renderStrip();
  renderPanel();
}

/* ---------- Actions ---------- */
async function sendCommand(sessionId, command, isApproval = false, { clearFirst = false } = {}) {
  const r = await postJson('/api/session/command', {
    sessionId,
    command,
    isApproval,
    runHeadless: ui.headless,
    clearFirst,
  });
  if (r.status === 423) {
    toast('พักงานรอ usage reset อยู่ คำสั่งยังไม่ถูกส่ง กด "ทำต่อเลย" ถ้าต้องการส่งตอนนี้', 'warn');
    return false;
  }
  if (!r.ok) {
    toast(`ส่งคำสั่งไม่สำเร็จ: ${r.data.error || r.data.message || r.status}`, 'err');
    return false;
  }
  toast(cleanMsg(r.data.message) || 'ส่งแล้ว', r.data.delivered === false ? 'warn' : 'ok');
  if (!isApproval) followOutput(sessionId);
  return true;
}

/**
 * A message just sent lands at the end of the chat. A reader who had scrolled up to re-read
 * would not see it arrive (and the room already says "thinking"), so the chat follows again.
 */
function followOutput(sessionId) {
  scrollState.set(sessionId, { top: 0, stick: true });
  const out = $('#f-out');
  if (out && mountedFocusId === sessionId) out.scrollTop = out.scrollHeight;
}

function openVscodeUri(uri) {
  const a = document.createElement('a');
  a.href = uri;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const Actions = {
  /** An overview card: the room opens in a modal over the overview, without switching pages. */
  openRoomModal(id) {
    if (!appState.sessions.some((x) => x.id === id)) return;
    if (ide.open && ide.sessionId !== id) Actions.closeIde();
    if (ui.modalId !== id) ui.panel = null; // a room's details open only when asked for
    ui.modalId = id;
    renderAll();
    if (ui.modalId !== id) return; // not on the overview (archived or filtered out)
    const ta = $('#cmd-input');
    // A wide screen goes straight to the composer; on a phone its keyboard would cover the room.
    if (ta && !ta.disabled && window.matchMedia('(min-width: 901px)').matches) ta.focus({ preventScroll: true });
    else roomModal.el.focus({ preventScroll: true });
  },
  closeRoomModal() {
    const id = ui.modalId;
    if (!id) return;
    ui.modalId = null;
    renderAll();
    // Back to the card that opened it.
    const card = [...document.querySelectorAll('#overview .rcard')].find((b) => b.getAttribute('data-args') === JSON.stringify([id]));
    if (card) card.focus();
  },
  selectRoom(id) {
    ui.selectedId = id;
    if (ui.view !== 'focus') ui.view = 'focus';
    const s = selected();
    if (s && s.lifecycle === 'history' && ui.lifecycle !== 'history') ui.lifecycle = 'history';
    if (s && s.lifecycle !== 'history' && ui.lifecycle === 'history') ui.lifecycle = 'live';
    // A room chosen from the overview may not be waiting on you; show it in the full list.
    if (s && ui.filter === 'attn' && roomState(s).key !== 'attn') ui.filter = 'all';
    if (ide.open && ide.sessionId !== id) Actions.closeIde();
    savePrefs();
    renderAll();
    // On a phone the room sits below the list: bring it into view after a tap.
    if (window.matchMedia('(max-width: 900px)').matches) {
      const focus = $('#focus');
      if (focus) focus.scrollIntoView({ block: 'start' });
    }
  },
  jumpToAttention() {
    const s = appState.sessions.find((x) => x.lifecycle !== 'history' && x.status === 'needs_input');
    if (!s) return;
    ui.lifecycle = 'live';
    ui.search = '';
    $('#search-input').value = '';
    Actions.selectRoom(s.id);
  },
  setLifecycle(v) {
    ui.lifecycle = v;
    savePrefs();
    renderAll();
  },
  navigate(key) {
    if (key === 'search') return Actions.openSearch();
    // The guild is its own page (public/guild.html): the same sessions, drawn as a game world.
    if (key === 'guild') {
      window.location.href = '/guild';
      return;
    }
    ui.view = key === 'overview' ? 'grid' : key === 'automation' || key === 'gora' ? key : 'focus';
    ui.lifecycle = key === 'history' ? 'history' : 'live';
    ui.filter = key === 'attn' ? 'attn' : 'all';
    if (key === 'overview' || key === 'automation' || key === 'gora') ui.panel = null;
    savePrefs();
    renderAll();
    if (key === 'automation' && !auto.loading) loadAutomation(); // refresh what was loaded before
    if (key === 'gora') goraLoadStatus(); // and the cards (the server keeps them a minute)
  },
  cycleTheme() {
    ui.theme = ui.theme === 'auto' ? 'light' : ui.theme === 'light' ? 'dark' : 'auto';
    applyTheme();
    savePrefs();
    renderSidebar();
    toast(ui.theme === 'auto' ? 'ธีมตามระบบ' : ui.theme === 'light' ? 'ธีมสว่าง' : 'ธีมมืด');
  },
  toggleView() {
    ui.view = ui.view === 'grid' ? 'focus' : 'grid';
    savePrefs();
    renderAll();
  },
  togglePanel(key) {
    ui.panel = ui.panel === key ? null : key;
    savePrefs();
    renderStrip();
    renderPanel();
  },
  openPanel(key) {
    if (ui.view !== 'focus') ui.view = 'focus';
    ui.panel = key;
    savePrefs();
    renderAll();
  },
  openFilters(_, el) {
    if (popoverKind === 'filters') return closePopover();
    openPopover(el, filtersPopoverHtml(), 'filters');
  },
  openModel(id, el) {
    const s = appState.sessions.find((x) => x.id === id);
    if (!s) return;
    if (popoverKind === 'model') return closePopover();
    openPopover(el, modelPopoverHtml(s), 'model', s.id);
  },
  openMore(id, el) {
    const s = appState.sessions.find((x) => x.id === id);
    if (!s) return;
    if (popoverKind === 'more') return closePopover();
    openPopover(el, morePopoverHtml(s), 'more', s.id);
  },
  togglePinnedOnly() {
    ui.pinnedOnly = !ui.pinnedOnly;
    closePopover();
    renderAll();
  },
  clearFilters() {
    ui.project = 'ALL';
    ui.category = 'ALL';
    ui.pinnedOnly = false;
    closePopover();
    renderAll();
  },
  setProject(v) {
    ui.project = v || 'ALL';
    renderAll();
  },
  setCategory(v) {
    ui.category = v || 'ALL';
    renderAll();
  },

  async setModel(id, value) {
    closePopover();
    const r = await postJson('/api/session/model-effort', { sessionId: id, model: value });
    const label = (MODELS.find((m) => m.value === value) || {}).label || value;
    if (!r.ok) return toast(`เปลี่ยน model ไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
    toast(r.data.delivered ? `ส่ง /model ${value} แล้ว (${label}) session ใหม่จะใช้ค่านี้ด้วย` : `ยังส่งเข้า terminal ไม่ได้ คำสั่ง /model เข้าคิวไว้`, r.data.delivered ? 'ok' : 'warn');
  },
  async setEffort(id, value) {
    closePopover();
    const r = await postJson('/api/session/model-effort', { sessionId: id, effort: value });
    if (!r.ok) return toast(`ปรับ effort ไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
    toast(r.data.delivered ? `ส่ง /effort ${value} แล้ว session ใหม่จะใช้ค่านี้ด้วย` : `ยังส่งเข้า terminal ไม่ได้ คำสั่ง /effort เข้าคิวไว้`, r.data.delivered ? 'ok' : 'warn');
  },

  async chooseOption(id, targetIndex, currentIndex, number, label) {
    const r = await postJson('/api/session/select-option', { sessionId: id, targetIndex, currentIndex, number, label });
    if (!r.ok) return toast(`เลือกไม่สำเร็จ: ${r.data.error || r.data.message || r.status}`, 'err');
    toast(cleanMsg(r.data.message) || `เลือก ${label}`, r.data.delivered === false ? 'warn' : 'ok');
  },
  /** Tick or untick a multi-select option on the dashboard only; nothing is sent yet. */
  toggleDraft(id, index) {
    const s = appState.sessions.find((x) => x.id === id);
    const p = s && s.interactivePrompt;
    if (!p) return;
    const key = askDraftKey(s, p);
    if (!askDrafts.has(key)) {
      askDrafts.set(key, new Set(p.options.filter((o) => isDraftable(p, o) && o.checked).map((o) => o.index)));
    }
    const draft = askDrafts.get(key);
    if (draft.has(index)) draft.delete(index);
    else draft.add(index);
    renderFocus();
  },
  /** Send the ticked set: Enter on every option whose tick differs from the terminal, then on to the next question. */
  async submitMulti(id) {
    const s = appState.sessions.find((x) => x.id === id);
    const p = s && s.interactivePrompt;
    if (!p) return;
    const key = askDraftKey(s, p);
    const toggles = p.options
      .filter((o) => isDraftable(p, o) && draftTicked(s, p, o) !== Boolean(o.checked))
      .map((o) => o.index);
    const r = await postJson('/api/session/multi-select', {
      sessionId: id,
      toggles,
      currentIndex: p.currentIndex || 1,
      nextIndex: p.nextIndex || null,
    });
    if (!r.ok || r.data.ok === false) {
      return toast(cleanMsg(r.data.message || r.data.error) || 'ส่งคำตอบไม่สำเร็จ', 'err');
    }
    askDrafts.delete(key);
    toast(cleanMsg(r.data.message) || 'ส่งคำตอบแล้ว');
  },
  /** Move the terminal's question tab from `from` to `to` with ←/→, one step at a time. */
  async askTab(id, to, from) {
    const delta = Number(to) - Number(from);
    const key = delta > 0 ? 'right' : 'left';
    for (let i = 0; i < Math.abs(delta); i++) {
      const r = await postJson('/api/session/send-key', { sessionId: id, key });
      if (!r.ok || r.data.ok === false) return toast(cleanMsg(r.data.message || r.data.error) || 'สลับคำถามไม่สำเร็จ', 'warn');
    }
  },
  async sendKey(id, key) {
    const r = await postJson('/api/session/send-key', { sessionId: id, key });
    if (!r.ok) toast(cleanMsg(r.data.message || r.data.error) || 'ส่งปุ่มไม่สำเร็จ', 'warn');
  },
  approve(id) {
    return sendCommand(id, '1', true);
  },
  approveWith(id, value) {
    return sendCommand(id, value, true);
  },
  quick(text) {
    const s = selected();
    if (s) return guardedSend(s, text);
  },
  /** The answer to "the terminal's box already has text": replace it, append to it, or cancel. */
  async confirmSend(mode) {
    const pending = ui.pendingSend;
    ui.pendingSend = null;
    const s = pending && appState.sessions.find((x) => x.id === pending.id);
    if (!s || mode === 'cancel') {
      if (s) updateComposerState(s);
      return;
    }
    updateComposerState(s);
    const sent = await sendCommand(s.id, pending.text, false, { clearFirst: mode === 'replace' });
    if (sent && pending.onSent) pending.onSent();
  },
  async clearTerminalInput(id) {
    const r = await postJson('/api/session/clear-input', { sessionId: id });
    toast(cleanMsg(r.data.message || r.data.error) || (r.ok ? 'ล้างแล้ว' : 'ล้างไม่สำเร็จ'), r.ok ? 'ok' : 'warn');
  },
  /** Claude Code's own "send queued messages now" chord, pressed in the room's terminal. */
  async sendQueuedNow(id) {
    const r = await postJson('/api/session/send-queued-now', { sessionId: id });
    const ok = r.ok && r.data.ok;
    toast(
      cleanMsg(r.data.message || r.data.error) || (ok ? 'สั่งส่งคิวแล้ว' : 'สั่งส่งคิวไม่สำเร็จ'),
      ok ? 'ok' : 'warn'
    );
  },
  /** Bring the unsent text into the dashboard composer to edit, and empty the terminal's box. */
  async editTerminalInput(id) {
    const s = appState.sessions.find((x) => x.id === id);
    const exact = s && s.terminalInput && s.terminalInput.exact;
    if (!exact) return;
    const r = await postJson('/api/session/clear-input', { sessionId: id });
    if (!r.ok) return toast(cleanMsg(r.data.message || r.data.error) || 'ล้างช่องพิมพ์ใน terminal ไม่สำเร็จ', 'warn');
    const ta = $('#cmd-input');
    if (ta && mountedFocusId === id) {
      ta.value = ta.value.trim() ? `${exact}\n${ta.value}` : exact;
      drafts.set(id, ta.value);
      autosize(ta);
      ta.focus();
    }
  },
  async submitCommand() {
    const s = selected();
    const ta = $('#cmd-input');
    if (!s || !ta) return;
    const list = attachments.get(s.id) || [];
    if (!ta.value.trim() && !list.length) return;
    if (list.some((a) => a.status === 'uploading')) {
      toast('รออัปโหลดไฟล์ให้เสร็จแล้วจะส่งให้', 'warn');
      await Promise.all(list.map((a) => a.done));
    }
    const failed = list.filter((a) => a.status === 'error');
    if (failed.length) {
      return toast(`มี ${failed.length} ไฟล์ที่อัปโหลดไม่สำเร็จ เอาออกแล้วลองแนบใหม่`, 'err');
    }
    const text = ta.value.trim();
    closeSlash();
    await guardedSend(s, messageWithAttachments(text, list.filter((a) => a.status === 'ready')), () => {
      const box = $('#cmd-input');
      if (box && mountedFocusId === s.id) {
        box.value = '';
        autosize(box);
      }
      drafts.delete(s.id);
      clearAttachments(s.id);
    });
  },
  pickFiles() {
    const input = $('#attach-input');
    if (input && !$('#cmd-input').disabled) input.click();
  },
  removeAttachment(sessionId, id) {
    const list = attachments.get(sessionId) || [];
    const item = list.find((a) => a.id === id);
    if (item && item.preview) URL.revokeObjectURL(item.preview);
    attachments.set(sessionId, list.filter((a) => a.id !== id));
    renderAttachTray(sessionId);
  },
  toggleHeadless() {
    ui.headless = !ui.headless;
    savePrefs();
    const s = selected();
    if (s) updateComposerState(s);
  },
  toggleMd() {
    ui.mdMode = !ui.mdMode;
    savePrefs();
    renderFocus();
  },
  fontSize(delta) {
    ui.fontSize = Math.min(20, Math.max(11, ui.fontSize + delta));
    savePrefs();
    const body = $('#f-out');
    if (body) body.style.fontSize = `${ui.fontSize}px`;
  },
  closeViewer() {
    viewer.open = false;
    viewer.sessionId = null;
    renderViewer();
  },
  async viewerOlder() {
    if (viewer.loading || viewer.olderDone) return;
    viewer.loading = true;
    const id = viewer.sessionId;
    const r = await getJson(`/api/transcript?sessionId=${encodeURIComponent(id)}&before=${viewer.from}&limit=40`);
    if (viewer.sessionId !== id) return;
    viewer.loading = false;
    if (r && r.ok) Object.assign(viewer, { lines: [...r.lines, ...viewer.lines], from: r.from, olderDone: r.done });
    renderViewer({ scroll: 'keep-older' });
  },
  async viewerNewer() {
    if (viewer.loading || viewer.newerDone) return;
    viewer.loading = true;
    const id = viewer.sessionId;
    const r = await getJson(`/api/transcript?sessionId=${encodeURIComponent(id)}&after=${viewer.to}&limit=40`);
    if (viewer.sessionId !== id) return;
    viewer.loading = false;
    if (r && r.ok) Object.assign(viewer, { lines: [...viewer.lines, ...r.lines], to: r.to, newerDone: r.done });
    renderViewer();
  },
  /** Load the page of messages just before what the output already shows. */
  async loadOlder(id) {
    const s = appState.sessions.find((x) => x.id === id);
    if (!s || !Number.isFinite(s.previewFrom)) return;
    let st = olderFor(s);
    if (!st) {
      st = { lines: [], from: s.previewFrom, anchor: s.previewFrom, transcript: s.transcriptPath, done: false, loading: false };
      olderMsgs.set(id, st);
    }
    if (st.loading || st.done) return;
    st.loading = true;
    syncOutput(s, true);
    const r = await getJson(`/api/session/conversation?sessionId=${encodeURIComponent(id)}&before=${st.from}&limit=40`);
    st.loading = false;
    if (!r || !r.ok) {
      syncOutput(s, true);
      return toast('โหลดข้อความก่อนหน้าไม่สำเร็จ', 'err');
    }
    st.lines = [...r.lines, ...st.lines];
    st.from = r.from;
    st.done = r.done;
    // Keep the reader where they were: the new lines appear above.
    const body = $('#f-out');
    const prevHeight = body ? body.scrollHeight : 0;
    const prevTop = body ? body.scrollTop : 0;
    scrollState.set(id, { top: prevTop, stick: false });
    syncOutput(s, true);
    if (body && mountedFocusId === id) {
      body.scrollTop = prevTop + (body.scrollHeight - prevHeight);
      scrollState.set(id, { top: body.scrollTop, stick: false });
    }
  },
  async copyOutput() {
    const s = selected();
    if (!s || !outputText(s)) return;
    try {
      await navigator.clipboard.writeText(outputText(s));
      toast('คัดลอกแล้ว');
    } catch {
      toast('คัดลอกไม่สำเร็จ', 'err');
    }
  },
  /** Focus mode: the room fills the screen, and the browser goes full screen when it allows. */
  toggleExpand() {
    ui.expanded = !ui.expanded;
    const root = document.documentElement;
    if (ui.expanded && !document.fullscreenElement && root.requestFullscreen) {
      root.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); // still fills the window if refused
    } else if (!ui.expanded && document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    renderFocus();
    const s = selected();
    const ta = $('#cmd-input');
    if (ui.expanded && s && ta && !ta.disabled) ta.focus({ preventScroll: true });
  },

  /** The Files panel, a diff's line number, and any path clicked in a room's chat. */
  async openInVsCode(id, file, line, column) {
    const r = await postJson('/api/session/open-vscode', {
      sessionId: id || undefined,
      file: file || undefined,
      line: line || 1,
      column: column || 1,
    });
    if (!r.ok || !r.data.uri) return toast(`เปิด VS Code ไม่ได้: ${r.data.error || r.status}`, 'err');
    openVscodeUri(r.data.uri);
    toast(cleanMsg(r.data.message));
  },
  async openIde(id, path) {
    if (files.sessionId !== id || !files.list.length) await loadFiles(id);
    ide.open = true;
    ide.sessionId = id;
    ide.path = path || (files.list[0] && files.list[0].path) || null;
    ide.mode = 'diff';
    closePopover();
    await loadIdeDetail();
    const code = $('#ide .code');
    if (code) code.focus({ preventScroll: true });
  },
  setIdeMode(mode) {
    ide.mode = mode;
    renderIde();
  },
  closeIde() {
    ide.open = false;
    ide.detail = null;
    renderIde();
  },
  reloadFiles() {
    const s = selected();
    if (s) loadFiles(s.id);
  },

  async togglePin(id, pinned) {
    const r = await postJson('/api/session/update', { sessionId: id, patch: { pinned: Boolean(pinned) } });
    if (!r.ok) return;
    if (pinned) await saveRoomMove(id); // pinning puts the room at the top of its group
    toast(pinned ? 'ปักหมุดแล้ว' : 'เลิกปักหมุดแล้ว');
  },
  openEdit(id) {
    closePopover();
    const s = appState.sessions.find((x) => x.id === id);
    if (!s) return;
    $('#edit-session-id').value = s.id;
    $('#edit-room-name').value = s.room || '';
    $('#edit-room-category').value = s.category || 'General';
    $('#edit-room-goal').value = s.goal || '';
    $('#edit-dialog').showModal();
  },
  async copyPath(id) {
    closePopover();
    const s = appState.sessions.find((x) => x.id === id);
    if (!s) return;
    try {
      await navigator.clipboard.writeText(s.cwd || '');
      toast('คัดลอก path แล้ว');
    } catch {
      toast('คัดลอกไม่สำเร็จ', 'err');
    }
  },
  async archiveRoom(id) {
    closePopover();
    const r = await postJson('/api/session/update', { action: 'archive', sessionId: id });
    if (r.ok) toast('เก็บเข้าประวัติแล้ว');
  },
  async removeRoom(id) {
    closePopover({ restoreFocus: true }); // the dialog then hands focus back to the ⋯ button
    const s = appState.sessions.find((x) => x.id === id);
    const ok = await confirmDialog({
      title: `ลบห้อง “${s ? s.room : id}” ถาวร?`,
      body: 'ห้องนี้จะหายจากประวัติและกู้คืนไม่ได้ บทสนทนาของ Claude Code ไม่ถูกลบ ยังค้นเจอได้ในหน้าค้นหา',
      confirmLabel: 'ลบถาวร',
      danger: true,
    });
    if (!ok) return;
    const r = await postJson('/api/session/update', { action: 'remove', sessionId: id });
    if (r.ok) toast('ลบแล้ว');
    else toast(`ลบไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
  },
  async clearHistory() {
    const n = appState.sessions.filter((x) => x.lifecycle === 'history' && !x.pinned).length;
    const ok = await confirmDialog({
      title: 'ล้างประวัติ?',
      body: `ห้องในประวัติที่ไม่ได้ปักหมุด ${n} ห้องจะถูกลบและกู้คืนไม่ได้ ห้องที่ปักหมุดไว้ยังอยู่`,
      confirmLabel: 'ล้างประวัติ',
      danger: true,
    });
    if (!ok) return;
    const r = await postJson('/api/session/update', { action: 'clear-history' });
    if (r.ok) toast('ล้างประวัติแล้ว');
    else toast(`ล้างประวัติไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
  },
  async resumeRoom(id) {
    closePopover();
    const r = await postJson('/api/session/resume', { sessionId: id, resume: true });
    toast(cleanMsg(r.data.message || r.data.error) || 'สั่งเปิดต่อแล้ว', r.ok ? 'ok' : 'err');
    if (r.ok) ui.lifecycle = 'live';
  },

  async installHooks() {
    const r = await postJson('/api/hooks/install', {});
    if (!r.ok) return toast(`ติดตั้ง hooks ไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
    appState.hooks = r.data;
    renderSidebar();
    renderList();
    toast('เชื่อม Claude Code hooks แล้ว ห้องที่เปิดไว้ก่อนหน้านี้ต้องเปิดใหม่ถึงจะส่งสถานะ');
  },
  async scanTerminals() {
    const r = await postJson('/api/console/scan', {});
    toast(r.ok ? 'สแกน terminal แล้ว' : 'สแกนไม่สำเร็จ', r.ok ? 'ok' : 'err');
  },

  /** Plan usage, on request: the server runs /usage in an idle terminal (the open room first). */
  async checkUsage() {
    if (usageCheck.loading) return;
    const wasHolding = Boolean(appState.usageGuard && appState.usageGuard.hold);
    const s = selected();
    usageCheck.loading = true;
    renderSidebar();
    renderPanel();
    const r = await postJson('/api/usage/check', s && s.lifecycle !== 'history' ? { preferSessionId: s.id } : {});
    usageCheck.loading = false;
    if (r.ok && r.data.usage) appState.usageGuard = r.data.usage;
    renderSidebar();
    renderPanel();
    renderHoldBanner();
    if (!r.ok) return toast(r.data.error || `เช็ค usage ไม่สำเร็จ (${r.status})`, 'err');
    const c = r.data.reading || {};
    const left = c.session
      ? `รอบ 5 ชม. เหลือ ${c.session.remainingPct}%`
      : c.week
      ? `รอบสัปดาห์เหลือ ${c.week.remainingPct}%`
      : 'อ่านได้บางส่วน';
    if (r.data.closed === false) {
      toast(`${left} แต่ปิดหน้าต่าง /usage ไม่สำเร็จ กด Esc ใน terminal ของห้อง ${c.room || ''} เอง`, 'warn');
    } else if (!wasHolding && r.data.usage && r.data.usage.hold) {
      toast(`${left} ต่ำกว่าเกณฑ์ เริ่มพักงานแล้ว`, 'warn');
    } else {
      toast(`เช็ค usage แล้ว: ${left}`);
    }
  },
  /** A room's context window use, read from its transcript when clicked (not live). */
  async checkContext(id) {
    const prev = ctxChecks.get(id);
    if (prev && prev.loading) return;
    ctxChecks.set(id, { data: prev && prev.data, loading: true });
    renderFocus();
    const data = await getJson(`/api/session/context?id=${encodeURIComponent(id)}`);
    if (!data || !data.ok) {
      ctxChecks.set(id, { data: prev && prev.data, loading: false });
      renderFocus();
      return toast(`เช็ค context ไม่สำเร็จ: ${(data && data.error) || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'}`, 'err');
    }
    ctxChecks.set(id, { data, loading: false });
    renderFocus();
  },
  async resumeNow() {
    const r = await postJson('/api/usage/config', { action: 'reset-and-resume' });
    if (!r.ok) return toast('ทำต่อไม่สำเร็จ', 'err');
    const n = (r.data.resumedSessions || []).length;
    toast(n ? `ส่งให้ ${n} ห้องทำงานต่อแล้ว` : 'ปลดพักแล้ว');
  },
  async simulateHold() {
    const ok = await confirmDialog({
      title: 'ทดสอบการพักงาน?',
      body: 'จำลองว่า usage เหลือ 6.5% ทุกห้องจะถูกบันทึก checkpoint และพักคำสั่งใหม่จนกว่าจะกด “ทำต่อเลย”',
      confirmLabel: 'เริ่มทดสอบ',
    });
    if (!ok) return;
    const r = await postJson('/api/usage/config', { action: 'simulate-low-quota' });
    toast(r.ok ? 'เริ่มพักงาน (จำลอง) แล้ว' : 'จำลองไม่สำเร็จ', r.ok ? 'warn' : 'err');
  },
  async toggleGuard(enabled) {
    const r = await postJson('/api/usage/config', { enabled: Boolean(enabled) });
    if (r.ok) toast(enabled ? 'เปิดการพักงานอัตโนมัติแล้ว' : 'ปิดการพักงานอัตโนมัติแล้ว', enabled ? 'ok' : 'warn');
  },
  async setThreshold(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 50) return toast('ใส่ได้ 1 ถึง 50', 'warn');
    const r = await postJson('/api/usage/config', { autoPauseThresholdPct: n });
    if (r.ok) toast(`จะพักเมื่อเหลือน้อยกว่า ${n}%`);
  },

  openSpawn() {
    const s = selected();
    const cwd = $('#spawn-cwd');
    if (!cwd.value && s && s.cwd) cwd.value = s.cwd;
    $('#spawn-dialog').showModal();
  },
};

/* ---------- Automated runs (claude -p, Agent SDK) ---------- */
// A full-width view like the overview: one card per working folder with its runs per hour, the
// longest idle gap and the newest runs; a run opens in the shared transcript viewer. Data comes
// from GET /api/automated and is refreshed every 30 s while the view is open.
ICON_PATHS.bot =
  '<rect x="4.5" y="8" width="15" height="11" rx="3.5"/><path d="M12 8V5"/><circle cx="12" cy="4" r="1" fill="currentColor" stroke="none"/><path d="M9.5 12.5v2M14.5 12.5v2"/><path d="M2.5 12.5v3M21.5 12.5v3"/>';

const AUTO_WINDOWS = [
  { hours: 24, label: '24 ชม.' },
  { hours: 72, label: '3 วัน' },
  { hours: 168, label: '7 วัน' },
];
const AUTO_REFRESH_MS = 30000;
const AUTO_ROWS = 8;
const AUTO_HOURS_KEY = 'amc.auto.hours';
const AUTO_REASON = {
  cut_off: 'จบกลางคัน',
  api_error: 'API error',
  interrupted: 'ถูกหยุด',
  no_reply: 'ไม่ได้ตอบ',
  max_tokens: 'ตอบยาวเกินกำหนด',
  refusal: 'Claude ปฏิเสธ',
  context_full: 'context เต็ม',
};
const auto = { hours: 24, data: null, loading: false, error: false, seq: 0, expanded: new Set() };
try {
  const saved = Number(localStorage.getItem(AUTO_HOURS_KEY));
  if (AUTO_WINDOWS.some((w) => w.hours === saved)) auto.hours = saved;
} catch {}

async function loadAutomation() {
  const seq = ++auto.seq;
  auto.loading = true;
  const r = await getJson(`/api/automated?hours=${auto.hours}`);
  if (seq !== auto.seq) return; // a newer request (another window) is on its way
  auto.loading = false;
  auto.error = !(r && r.ok);
  if (r && r.ok) auto.data = r;
  renderAutomation();
}

function autoSameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "01:10" today, "25 พ.ย. 23:10" on another day (or always with `withDay`). */
function autoTime(iso, withDay = false) {
  if (!iso) return '-';
  const d = new Date(iso);
  const t = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
  if (!withDay && autoSameDay(d, new Date())) return t;
  return `${d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })} ${t}`;
}

function autoSpan(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} นาที`;
  const days = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (days) return h ? `${days} วัน ${h} ชม.` : `${days} วัน`;
  return m % 60 ? `${h} ชม. ${m % 60} นาที` : `${h} ชม.`;
}

function autoDuration(ms) {
  const s = Math.round(Number(ms || 0) / 1000);
  return s < 60 ? `${s} วิ` : autoSpan(s / 60);
}

function autoRange(fromIso, toIso) {
  const a = new Date(fromIso);
  const b = new Date(toIso);
  if (autoSameDay(a, b) && autoSameDay(b, new Date())) return `${autoTime(fromIso)}–${autoTime(toIso)}`;
  return `${autoTime(fromIso, true)} – ${autoTime(toIso, true)}`;
}

/** Runs per hour as bars (failed part in rose), over a strip that shows how long work ran. */
function autoSparkHtml(g, hours) {
  const n = g.hourly.length;
  const slot = 10;
  const H = 52;
  const strip = 4;
  const floor = H - strip - 2; // bars stand on the activity strip
  const max = Math.max(1, ...g.hourly.map((h) => h.runs));
  const pad = (x) => String(x).padStart(2, '0');
  const cells = g.hourly
    .map((h, i) => {
      const x = i * slot + 1.5;
      const w = slot - 3;
      const from = new Date(h.hourStart);
      const when = `${autoTime(h.hourStart, hours > 24)}–${pad((from.getHours() + 1) % 24)}:00`;
      const tip =
        h.runs || h.activeMinutes
          ? [when, `${h.runs} รัน${h.failed ? ` (พัง ${h.failed})` : ''}`, `${formatTokens(h.tokens)} tokens`, h.activeMinutes ? `มีงานรัน ${h.activeMinutes} นาที` : '']
              .filter(Boolean)
              .join(' · ')
          : `${when} · ไม่มีงาน`;
      let bars = '';
      if (h.runs) {
        const bh = Math.max(4, (h.runs / max) * (floor - 2));
        const fh = h.failed ? Math.min(bh, Math.max(3, (bh * h.failed) / h.runs)) : 0;
        if (bh - fh > 0) bars += `<rect class="sp-run" x="${x}" y="${(floor - bh).toFixed(1)}" width="${w}" height="${(bh - fh).toFixed(1)}"/>`;
        if (fh) bars += `<rect class="sp-fail" x="${x}" y="${(floor - fh).toFixed(1)}" width="${w}" height="${fh.toFixed(1)}"/>`;
      }
      const base = h.activeMinutes
        ? `<rect class="sp-active" x="${x}" y="${H - strip}" width="${w}" height="${strip}" fill-opacity="${(0.3 + 0.7 * Math.min(1, h.activeMinutes / 60)).toFixed(2)}"/>`
        : `<rect class="sp-track" x="${x}" y="${H - strip}" width="${w}" height="${strip}"/>`;
      return `<g><title>${escapeHtml(tip)}</title><rect class="sp-hit" x="${i * slot}" y="0" width="${slot}" height="${H}"/>${bars}${base}</g>`;
    })
    .join('');
  const step = hours <= 24 ? 6 : hours <= 72 ? 12 : 24;
  const labels = g.hourly
    .map((h, i) => {
      const d = new Date(h.hourStart);
      const left = (i / n) * 100;
      if (d.getHours() % step !== 0 || left > 94) return '';
      const text = d.getHours() === 0 && hours > 24 ? d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }) : `${pad(d.getHours())}:00`;
      return `<span class="${left < 4 ? 'is-first' : ''}" style="left:${left.toFixed(2)}%">${escapeHtml(text)}</span>`;
    })
    .join('');
  const label = `จำนวนรันต่อชั่วโมง ${g.runs} รัน${g.failed ? ` พัง ${g.failed}` : ''}`;
  return `<div class="auto-spark">
      <svg viewBox="0 0 ${n * slot} ${H}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(label)}">${cells}</svg>
      <div class="auto-axis" aria-hidden="true">${labels}</div>
    </div>`;
}

function autoIdleHtml(g) {
  const parts = [];
  if (g.longestIdle && g.longestIdleMinutes >= 1) {
    parts.push(`ว่างนานสุด <b>${escapeHtml(autoSpan(g.longestIdleMinutes))}</b> (${escapeHtml(autoRange(g.longestIdle.from, g.longestIdle.to))})`);
  }
  if (!g.running && g.idleSinceMinutes >= 30) parts.push(`ไม่มีรันใหม่มา ${escapeHtml(autoSpan(g.idleSinceMinutes))}`);
  if (!parts.length) parts.push(g.runs < 2 ? 'มีรันเดียวในช่วงนี้' : 'รันต่อเนื่อง ไม่มีช่วงว่าง');
  return `<p class="auto-idle">${icon('clock', 15)}<span>${parts.join(' · ')}</span></p>`;
}

function autoRunHtml(r, g) {
  const [cls, label] =
    r.status === 'ok' ? ['s-done', 'สำเร็จ'] : r.status === 'running' ? ['s-work', 'กำลังรัน'] : ['s-hold', AUTO_REASON[r.reason] || 'ไม่สำเร็จ'];
  const note =
    r.status === 'failed' ? [r.reason === 'cut_off' ? `หยุดหลัง ${r.turns} turns` : '', r.detail || ''].filter(Boolean).join(' · ') : '';
  const tip = [
    r.firstPrompt || '',
    [r.model ? modelLabel(r.model) : '', `${r.turns} turns`, `${r.toolCalls} tool calls${r.toolErrors ? ` (error ${r.toolErrors})` : ''}`].filter(Boolean).join(' · '),
  ]
    .filter(Boolean)
    .join('\n');
  const title = `${g.folder} · ${autoTime(r.startedAt, true)}`;
  return `<li><button class="auto-run" ${act('openAutoRun', r.sessionId, title)} title="${escapeHtml(tip)}">
      <span class="ar-time num">${escapeHtml(autoTime(r.startedAt))}</span>
      <span class="ar-dur num">${escapeHtml(autoDuration(r.durationMs))}</span>
      <span class="ar-tok num">${escapeHtml(formatTokens(r.tokens))}</span>
      <span class="ar-state"><span class="pill ${cls}">${escapeHtml(label)}</span></span>
      <span class="ar-prompt"><span class="ar-text">${escapeHtml(r.firstPrompt || 'ไม่มีข้อความสั่งงาน')}</span>${note ? `<span class="ar-note">${escapeHtml(note)}</span>` : ''}</span>
    </button></li>`;
}

function autoGroupHtml(g, hours) {
  const stats = [
    `<span class="pill"><b class="num">${g.runs}</b>รัน</span>`,
    g.failed ? `<span class="pill s-hold"><b class="num">${g.failed}</b>ไม่สำเร็จ</span>` : '',
    g.running ? `<span class="pill s-work"><b class="num">${g.running}</b>กำลังรัน</span>` : '',
    `<span class="pill" title="tokens ใหม่ (input, output และ cache write)"><b class="num">${escapeHtml(formatTokens(g.tokens))}</b>tokens</span>`,
    `<span class="pill" title="${escapeHtml(g.lastRunAt ? new Date(g.lastRunAt).toLocaleString('th-TH') : '')}">ล่าสุด ${escapeHtml(autoTime(g.lastRunAt))}</span>`,
  ].join('');
  const expanded = auto.expanded.has(g.key);
  const rows = expanded ? g.recent : g.recent.slice(0, AUTO_ROWS);
  const today = new Date();
  const multiDay = rows.some((r) => !autoSameDay(new Date(r.startedAt), today));
  const more =
    g.recent.length > AUTO_ROWS
      ? `<button class="btn btn-ghost btn-sm auto-more" ${act('toggleAutoRuns', g.key)}>${expanded ? 'ย่อรายการ' : `ดูอีก ${g.recent.length - AUTO_ROWS} รัน`}</button>`
      : '';
  const capped = g.runs > g.recent.length ? `<span class="auto-cap">${g.recent.length} จาก ${g.runs} รัน</span>` : '';
  return `
    <section class="auto-card" aria-label="${escapeHtml(g.folder)}">
      <div class="auto-head">${icon('folder', 16)}<span class="auto-name">${escapeHtml(g.folder)}</span></div>
      <div class="auto-path mono" title="${escapeHtml(g.cwd || '')}">${escapeHtml(g.cwd || '')}</div>
      <div class="auto-stats">${stats}</div>
      ${autoSparkHtml(g, hours)}
      ${autoIdleHtml(g)}
      <div class="auto-sub">รันล่าสุด${capped}</div>
      <ol class="auto-runs ${multiDay ? 'is-days' : ''}">${rows.map((r) => autoRunHtml(r, g)).join('')}</ol>
      ${more}
    </section>`;
}

function renderAutomation() {
  const el = $('#automation');
  if (!el || ui.view !== 'automation') return;
  const d = auto.data && auto.data.windowHours === auto.hours ? auto.data : null;
  if (!d && !auto.loading && !auto.error) loadAutomation();
  const win = AUTO_WINDOWS.find((w) => w.hours === auto.hours) || AUTO_WINDOWS[0];
  const chips = AUTO_WINDOWS.map(
    (w) => `<button class="chip" aria-pressed="${w.hours === auto.hours}" ${act('setAutoWindow', w.hours)}>${escapeHtml(w.label)}</button>`
  ).join('');
  const t = d && d.totals;
  const summary =
    t && t.runs
      ? [
          `<span class="pill"><b class="num">${t.runs}</b>รัน</span>`,
          t.failed ? `<span class="pill s-hold"><b class="num">${t.failed}</b>ไม่สำเร็จ</span>` : '',
          t.running ? `<span class="pill s-work"><b class="num">${t.running}</b>กำลังรัน</span>` : '',
          `<span class="pill"><b class="num">${escapeHtml(formatTokens(t.tokens))}</b>tokens</span>`,
        ].join('')
      : '';
  const updated = auto.error ? 'อัปเดตไม่สำเร็จ' : d ? `อัปเดต ${autoTime(d.generatedAt)}` : '';
  const head = `
    <div class="ov-top">
      <h2 class="ov-title">งานอัตโนมัติ</h2>
      <div class="ov-summary" aria-label="สรุปงานอัตโนมัติ">${summary}</div>
      <div class="auto-tools">
        <span class="auto-updated">${escapeHtml(updated)}</span>
        <div class="auto-win" role="group" aria-label="ช่วงเวลา">${chips}</div>
        <button class="icon-btn icon-btn-sm" ${act('refreshAutomation')} aria-label="โหลดใหม่" title="โหลดใหม่">${icon('refresh', 16)}</button>
      </div>
    </div>
    <p class="auto-intro">งานที่รันด้วย <code>claude -p</code> หรือ Agent SDK ไม่มีห้องใน dashboard จึงสรุปไว้ที่นี่ แยกตามโฟลเดอร์ที่รัน</p>`;
  let body;
  if (!d) {
    body = auto.error
      ? `<div class="empty-list">อ่านข้อมูลงานอัตโนมัติไม่ได้<br><button class="btn btn-sm" ${act('refreshAutomation')}>ลองอีกครั้ง</button></div>`
      : '<div class="empty-list">กำลังอ่าน transcript…</div>';
  } else if (!d.groups.length) {
    body = `<div class="empty-list">ช่วง ${escapeHtml(win.label)} ที่ผ่านมาไม่มีงานอัตโนมัติ<br>เมื่อสคริปต์หรือเครื่องมือรัน <code>claude -p</code> หรือ Agent SDK งานจะขึ้นที่นี่ตามโฟลเดอร์ที่รัน</div>`;
  } else {
    body = `<div class="auto-groups">${d.groups.map((g) => autoGroupHtml(g, d.windowHours)).join('')}</div>`;
  }
  setHTML(el, head + body);
}

Object.assign(Actions, {
  setAutoWindow(hours) {
    if (!AUTO_WINDOWS.some((w) => w.hours === hours) || hours === auto.hours) return;
    auto.hours = hours;
    try {
      localStorage.setItem(AUTO_HOURS_KEY, String(hours));
    } catch {}
    auto.error = false;
    loadAutomation();
    renderAutomation();
  },
  refreshAutomation() {
    auto.error = false;
    loadAutomation();
    renderAutomation();
  },
  toggleAutoRuns(key) {
    if (auto.expanded.has(key)) auto.expanded.delete(key);
    else auto.expanded.add(key);
    renderAutomation();
  },
  openAutoRun(sessionId, title) {
    openTranscriptViewer(String(sessionId || ''), { title: String(title || '') });
  },
});

setInterval(() => {
  if (ui.view === 'automation' && !document.hidden && !auto.loading) loadAutomation();
}, AUTO_REFRESH_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && ui.view === 'automation' && !auto.loading) loadAutomation();
});

/* ---------- Event delegation ---------- */
document.addEventListener('click', (e) => {
  const pop = $('#popover');
  if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('[data-act="openModel"],[data-act="openMore"],[data-act="openFilters"]')) {
    closePopover();
  }
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  runAction(el, 'data-act');
});

// Leaving browser full screen (Esc, F11) also leaves focus mode, so the two never disagree.
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && ui.expanded) {
    ui.expanded = false;
    renderFocus();
  }
});

// A file dropped outside the composer would make the browser open it and leave the dashboard.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (e) => {
    if (e.dataTransfer && [...e.dataTransfer.types].includes('Files') && !e.defaultPrevented) e.preventDefault();
  });
}

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change-act]');
  if (el) runAction(el, 'data-change-act', [el.value]);
});

function isTyping(target) {
  return Boolean(target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable="true"]'));
}

document.addEventListener('keydown', (e) => {
  // An open dialog takes the keys (Esc closes just the dialog); nothing behind it reacts.
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') {
    const layer = escapeLayer({
      dragging: drag.active,
      viewer: viewer.open,
      popover: popoverKind,
      ide: ide.open,
      expanded: ui.expanded,
      panel: ui.panel,
      typing: isTyping(e.target),
      roomModal: ui.modalId,
      goraCard: ui.view === 'gora' && Boolean(gora.openKey),
    });
    if (layer === 'drag') return endDrag(false);
    if (layer === 'viewer') return Actions.closeViewer();
    if (layer === 'popover') return closePopover({ restoreFocus: true });
    if (layer === 'ide') return Actions.closeIde();
    if (layer === 'expanded') return Actions.toggleExpand();
    if (layer === 'panel') return Actions.togglePanel(ui.panel);
    if (layer === 'roomModal') return Actions.closeRoomModal();
    if (layer === 'goraCard') return Actions.goraBack();
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    const card = typeof e.target.closest === 'function' && e.target.closest('.rcard[data-group]');
    if (card) {
      e.preventDefault();
      nudgeRoom(card, e.key === 'ArrowUp' ? -1 : 1);
    }
    return;
  }
  if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
  if ((e.key === 'f' || e.key === 'F') && (ui.view === 'focus' || ui.modalId) && selected() && !ide.open) {
    e.preventDefault();
    Actions.toggleExpand();
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    $(ui.view === 'search' ? '#gs-input' : ui.view === 'gora' ? '#gd-search' : '#search-input').focus();
    return;
  }
  if (ide.open && (e.key === 'j' || e.key === 'k')) {
    const i = files.list.findIndex((f) => f.path === ide.path);
    const next = files.list[i + (e.key === 'j' ? 1 : -1)];
    if (next) Actions.openIde(ide.sessionId, next.path);
    return;
  }
  if (!ide.open && ui.view === 'focus' && (e.key === 'j' || e.key === 'k')) {
    const order = railOrder();
    const i = order.findIndex((s) => s.id === ui.selectedId);
    const next = order[i + (e.key === 'j' ? 1 : -1)];
    if (next) {
      Actions.selectRoom(next.id);
      const row = document.querySelector('.rcard[aria-current="true"]');
      if (row) row.scrollIntoView({ block: 'nearest' });
    }
  }
});

/* ---------- Drag to reorder rooms (within a status group) ---------- */
// Mouse: press and move. Touch: hold ~0.3 s, then move (a quick swipe still scrolls).
// Keyboard: Alt+↑ / Alt+↓ on a focused card.
const drag = { pending: null, active: null, dirty: false, raf: 0, suppressClickUntil: 0 };
const DRAG_SLOP_PX = 6;
const TOUCH_SLOP_PX = 8;
const LONG_PRESS_MS = 320;
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function groupCards(card) {
  return [...card.parentElement.querySelectorAll(`.rcard[data-group="${CSS.escape(card.dataset.group)}"]`)];
}

function scrollParent(el) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
  }
  return document.scrollingElement;
}

/** Put `id` just before `beforeId` (or just after `afterId`) in the saved order, then store it. */
async function saveRoomMove(id, { beforeId = null, afterId = null } = {}) {
  const order = manualOrderIds().filter((x) => x !== id);
  let at = beforeId ? order.indexOf(beforeId) : afterId ? order.indexOf(afterId) + 1 : 0;
  if (at < 0) at = order.length;
  order.splice(at, 0, id);
  const byId = new Map(appState.sessions.map((s) => [s.id, s]));
  order.forEach((x, i) => {
    const s = byId.get(x);
    if (s) s.sortOrder = i;
  });
  renderAll();
  const r = await postJson('/api/session/update', { action: 'reorder', order });
  if (!r.ok) toast(`บันทึกลำดับไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
}

function startDrag() {
  const p = drag.pending;
  drag.pending = null;
  if (!p || !p.card.isConnected) return;
  clearTimeout(p.timer);
  const rect = p.card.getBoundingClientRect();
  drag.active = {
    card: p.card,
    id: p.card.dataset.id,
    pointerId: p.pointerId,
    y: p.lastY,
    grab: p.startY - rect.top,
    dy: 0,
    startIndex: groupCards(p.card).indexOf(p.card),
    scroller: scrollParent(p.card),
  };
  try {
    p.card.setPointerCapture(p.pointerId);
  } catch {
    // capture is best effort; window listeners still follow the pointer
  }
  p.card.classList.add('is-dragging');
  document.body.classList.add('is-reordering');
  drag.raf = requestAnimationFrame(dragFrame);
}

/** Keep the held card under the pointer and move it past group siblings whose middle it crosses. */
function followPointer() {
  const d = drag.active;
  if (!d) return;
  const { card } = d;
  const cards = groupCards(card);
  const layoutTop = card.getBoundingClientRect().top - d.dy;
  // The card can't leave its status group, so it stays within the group's span (a little give).
  const give = 3;
  const minDy = Math.min(...cards.map((c) => c.offsetTop)) - card.offsetTop - give;
  const maxDy = Math.max(...cards.map((c) => c.offsetTop + c.offsetHeight)) - card.offsetHeight - card.offsetTop + give;
  d.dy = Math.min(maxDy, Math.max(minDy, d.y - d.grab - layoutTop));
  card.style.translate = `0 ${d.dy}px`;

  const sibs = cards.filter((c) => c !== card);
  const center = card.offsetTop + d.dy + card.offsetHeight / 2;
  const before = sibs.find((s) => center < s.offsetTop + s.offsetHeight / 2) || null;
  if (before === (cards[cards.indexOf(card) + 1] || null)) return;

  const oldTops = new Map(sibs.map((s) => [s, s.offsetTop]));
  const oldTop = card.offsetTop;
  if (before) before.before(card);
  else sibs[sibs.length - 1].after(card);
  d.dy -= card.offsetTop - oldTop;
  card.style.translate = `0 ${d.dy}px`;
  if (reduceMotion()) return;
  for (const s of sibs) {
    const delta = oldTops.get(s) - s.offsetTop;
    if (delta) s.animate([{ translate: `0 ${delta}px` }, { translate: '0 0' }], { duration: 170, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' });
  }
}

/** Auto-scroll near the list's edges while a card is held. */
function dragFrame() {
  const d = drag.active;
  if (!d) return;
  const sc = d.scroller;
  const box = sc === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : sc.getBoundingClientRect();
  const edge = 56;
  let step = 0;
  if (d.y < box.top + edge) step = -Math.min(16, Math.ceil((box.top + edge - d.y) / 4));
  else if (d.y > box.bottom - edge) step = Math.min(16, Math.ceil((d.y - (box.bottom - edge)) / 4));
  if (step) sc.scrollTop += step;
  followPointer();
  drag.raf = requestAnimationFrame(dragFrame);
}

function cancelPending() {
  if (drag.pending) clearTimeout(drag.pending.timer);
  drag.pending = null;
}

function endDrag(commit) {
  const d = drag.active;
  if (!d) return;
  cancelAnimationFrame(drag.raf);
  drag.active = null;
  drag.suppressClickUntil = performance.now() + 400;
  d.card.classList.remove('is-dragging');
  d.card.style.translate = '';
  document.body.classList.remove('is-reordering');
  const cards = groupCards(d.card);
  const idx = cards.indexOf(d.card);
  if (!commit || idx === d.startIndex) {
    drag.dirty = false;
    d.card.parentElement.__html = null; // put the DOM back exactly as rendered
    renderList();
    return;
  }
  const beforeId = cards[idx + 1] ? cards[idx + 1].dataset.id : null;
  const afterId = beforeId ? null : cards[idx - 1] ? cards[idx - 1].dataset.id : null;
  drag.dirty = false;
  saveRoomMove(d.id, { beforeId, afterId });
}

function nudgeRoom(card, dir) {
  const cards = groupCards(card);
  const target = cards[cards.indexOf(card) + dir];
  if (!target) return;
  const id = card.dataset.id;
  saveRoomMove(id, dir < 0 ? { beforeId: target.dataset.id } : { afterId: target.dataset.id });
  const again = document.querySelector(`.rcard[data-id="${CSS.escape(id)}"]`);
  if (again) {
    again.focus({ preventScroll: true });
    again.scrollIntoView({ block: 'nearest' });
  }
}

const railList = $('#rail-list');
railList.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || drag.active) return;
  const card = e.target.closest('.rcard[data-group]');
  if (!card) return;
  cancelPending();
  drag.pending = {
    card,
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    lastY: e.clientY,
    touch: e.pointerType !== 'mouse',
    timer: 0,
  };
  if (drag.pending.touch) drag.pending.timer = setTimeout(startDrag, LONG_PRESS_MS);
});
window.addEventListener('pointermove', (e) => {
  const p = drag.pending;
  if (p && e.pointerId === p.pointerId) {
    p.lastY = e.clientY;
    const moved = Math.hypot(e.clientX - p.startX, e.clientY - p.startY);
    if (p.touch && moved > TOUCH_SLOP_PX) cancelPending(); // a swipe: let the list scroll
    else if (!p.touch && moved > DRAG_SLOP_PX) startDrag();
    return;
  }
  if (drag.active && e.pointerId === drag.active.pointerId) {
    drag.active.y = e.clientY;
    followPointer();
  }
});
window.addEventListener('pointerup', (e) => {
  cancelPending();
  if (drag.active && e.pointerId === drag.active.pointerId) endDrag(true);
});
window.addEventListener('pointercancel', () => {
  cancelPending();
  endDrag(false);
});
// Once a touch drag has started, stop the page from scrolling under the finger.
railList.addEventListener('touchmove', (e) => {
  if (drag.active) e.preventDefault();
}, { passive: false });
railList.addEventListener('contextmenu', (e) => {
  if (drag.pending || drag.active) e.preventDefault();
});
// The click that ends a drag must not also open the room.
railList.addEventListener('click', (e) => {
  if (performance.now() < drag.suppressClickUntil) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

$('#search-input').addEventListener('input', (e) => {
  ui.search = e.target.value || '';
  renderAll();
});
$('#search-icon').innerHTML = icon('search', 15);

/* ---------- Notifications: transitions (pure; test/notify.test.js runs this block in node) ---------- */
// A room that flips back and forth must not ring again: one ring per room and kind in this window.
const NOTIFY_REPEAT_MS = 20000;
// The statuses worth a system notification, and the kind each one rings as.
const NOTIFY_KIND = { needs_input: 'attn', done: 'done' };
// A guild quest (see public/guild.js) ends many turns on its way: only where the quest itself
// lands rings, and a quest stopped by the person rings nothing.
const NOTIFY_QUEST_KIND = { done: 'done', failed: 'done', paused: 'attn', stalled: 'attn' };
const QUEST_MOVING = new Set(['launching', 'running']);

/**
 * Which live rooms just changed into "needs you" or "done". Pure, so node can run it.
 *   memory    what the previous call returned (null on a fresh load)
 *   sessions  the snapshot's rooms
 *   now       ms clock; viewingId: the room on screen right now (never rings)
 *   baseline  true for the first snapshot of a connection: remember it, ring for nothing
 * Returns { memory, events: [{ id, kind }] }. A room seen for the first time, a history room and
 * a room that did not change are silent; a repeat of the same kind within NOTIFY_REPEAT_MS too.
 * A room on a running quest does not ring "done" between the quest's steps; the quest reaching
 * done/failed rings "done" and paused/stalled rings "attn", once per room per snapshot.
 */
function notifyTransitions(memory, sessions, { now = 0, viewingId = null, baseline = false } = {}) {
  const prev = memory && memory.status && !baseline ? memory.status : null;
  const prevQuest = memory && memory.quest && !baseline ? memory.quest : null;
  const sent = new Map(memory && memory.sent ? memory.sent : []);
  const status = new Map();
  const quest = new Map();
  const events = [];
  for (const s of sessions || []) {
    if (!s || !s.id || s.lifecycle === 'history') continue;
    const questState = (s.quest && s.quest.state) || null;
    status.set(s.id, s.status);
    quest.set(s.id, questState);
    let kind = null;
    if (
      prevQuest &&
      prevQuest.has(s.id) &&
      questState &&
      prevQuest.get(s.id) !== questState &&
      Object.prototype.hasOwnProperty.call(NOTIFY_QUEST_KIND, questState)
    ) {
      kind = NOTIFY_QUEST_KIND[questState];
    } else if (prev && prev.has(s.id) && prev.get(s.id) !== s.status) {
      kind = Object.prototype.hasOwnProperty.call(NOTIFY_KIND, s.status) ? NOTIFY_KIND[s.status] : null;
      if (kind === 'done' && QUEST_MOVING.has(questState)) kind = null;
    }
    if (!kind || s.id === viewingId) continue;
    const last = sent.get(s.id);
    if (last && last.kind === kind && now - last.at < NOTIFY_REPEAT_MS) continue;
    sent.set(s.id, { kind, at: now });
    events.push({ id: s.id, kind });
  }
  for (const [id, last] of sent) if (!status.has(id) || now - last.at >= NOTIFY_REPEAT_MS) sent.delete(id);
  return { memory: { status, quest, sent }, events };
}

/** Notification text is plain: no Markdown, emoji or line breaks, cut to `max` characters. */
function notifyPlain(text, max = 80) {
  const flat = String(text || '')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/`+|\*\*|__|~~/g, '')
    .replace(/(^|[^\w])[*_]([^*_\n]+)[*_](?=[^\w]|$)/g, '$1$2')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : flat;
}

/** Title and body for a room's notification, in Thai. */
function notifyMessage(s, kind) {
  const title = notifyPlain(s.room || s.project || 'ห้อง Agent', 60);
  const q = s.quest || null;
  const reason = q && q.stateReason ? `: ${notifyPlain(q.stateReason)}` : '';
  if (q && kind === 'attn' && s.status !== 'needs_input' && (q.state === 'paused' || q.state === 'stalled')) {
    return { title, body: `เควสต์หยุดรอคุณ${reason}` };
  }
  if (q && kind === 'done' && q.state === 'failed') return { title, body: `เควสต์ไม่ผ่าน${reason}` };
  if (kind === 'attn') {
    const p = s.interactivePrompt;
    const n = p && Array.isArray(p.questions) ? p.questions.length : 0;
    if (p && p.question) return { title, body: `รอคุณตอบ${n > 1 ? ` ${n} ข้อ` : ''}: ${notifyPlain(p.question)}` };
    if (s.pendingAction) return { title, body: `รอคุณยืนยัน: ${notifyPlain(s.pendingAction)}` };
    return { title, body: 'ห้องนี้รอคุณอยู่' };
  }
  // The TL;DR can still be the waiting notice ("⚠️ ...") or the server's default greeting.
  const tldr = String(s.tldr || '');
  const usable = tldr && !/^\s*⚠/.test(tldr) && !tldr.includes('พร้อมรับคำสั่งผ่าน Terminal');
  const lead = q && q.state === 'done' ? 'เควสต์สำเร็จ' : 'ทำเสร็จแล้ว';
  return { title, body: usable ? `${lead}: ${notifyPlain(tldr)}` : lead };
}
/* ---------- Notifications: browser wiring ---------- */

// The toggle persists with the other prefs; it is read here so this feature stays in one place.
PREF_KEYS.push('notify');
ui.notify = false;
try {
  ui.notify = JSON.parse(localStorage.getItem(PREF_KEY) || '{}').notify === true;
} catch {}

ICON_PATHS.bell = '<path d="M12 3.5v1.7"/><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.8h-14z"/><path d="M10 20.8a2 2 0 0 0 4 0"/>';
ICON_PATHS.bellOff = `${ICON_PATHS.bell}<path d="M4.5 4.5l15 15"/>`;

const NOTIFY_BASE_TITLE = document.title || 'Mission Control';
const notifyState = { memory: null, baseline: true, open: new Map() };

/** 'granted' | 'denied' | 'default', or 'unsupported' where the page cannot notify at all. */
function notifyPermission() {
  return typeof window.Notification === 'function' ? window.Notification.permission : 'unsupported';
}

function notifyActive() {
  return Boolean(ui.notify) && notifyPermission() === 'granted';
}

/** The room the person is looking at: open in focus view or the overview's modal, in a visible and focused window. */
function viewingRoomId() {
  if ((ui.view !== 'focus' && !ui.modalId) || document.visibilityState !== 'visible' || !document.hasFocus()) return null;
  return ui.selectedId;
}

/** The sidebar's bell: pressed while notifications will ring, amber ink when the browser blocks them. */
function notifyToolHtml() {
  const perm = notifyPermission();
  const on = Boolean(ui.notify) && perm === 'granted';
  const blocked = Boolean(ui.notify) && !on;
  const title = on
    ? 'แจ้งเตือนเปิดอยู่ เตือนเมื่อห้องรอคุณหรือทำเสร็จ (คลิกเพื่อปิด)'
    : perm === 'unsupported'
    ? 'เบราว์เซอร์นี้แจ้งเตือนไม่ได้'
    : blocked
    ? 'เบราว์เซอร์บล็อกการแจ้งเตือนอยู่ คลิกเพื่อดูวิธีเปิด'
    : 'แจ้งเตือนปิดอยู่ คลิกเพื่อเปิด จะเตือนเมื่อห้องรอคุณหรือทำเสร็จ';
  return `<button class="icon-btn notify-btn ${blocked ? 'is-warn' : ''}" ${act('toggleNotify')} aria-pressed="${on}" aria-label="แจ้งเตือนเมื่อห้องรอคุณหรือทำเสร็จ" title="${escapeHtml(title)}">${icon(on ? 'bell' : 'bellOff', 18)}</button>`;
}

/** "(2) Mission Control" while rooms wait on you. */
function updateTabTitle() {
  const n = appState.sessions.filter((s) => s.lifecycle !== 'history' && s.status === 'needs_input').length;
  const title = n ? `(${n}) ${NOTIFY_BASE_TITLE}` : NOTIFY_BASE_TITLE;
  if (document.title !== title) document.title = title;
}

/** The next snapshot is a new baseline (the SSE stream reconnected): remember it, ring for nothing. */
function notifyRebase() {
  notifyState.baseline = true;
}

/** Runs after every snapshot: remembers each room's status and rings for the ones that changed. */
function notifyOnSnapshot() {
  const { memory, events } = notifyTransitions(notifyState.memory, appState.sessions, {
    now: Date.now(),
    viewingId: viewingRoomId(),
    baseline: notifyState.baseline,
  });
  notifyState.memory = memory;
  notifyState.baseline = false;
  updateTabTitle();
  closeViewedNotification();
  if (!notifyActive()) return;
  for (const e of events) showRoomNotification(e.id, e.kind);
}

function showRoomNotification(id, kind) {
  const s = appState.sessions.find((x) => x.id === id);
  if (!s) return;
  const { title, body } = notifyMessage(s, kind);
  let n;
  try {
    // One tag per room: a newer notification replaces the older one instead of stacking.
    // The OS draws title and body as plain text, so they are not HTML-escaped.
    n = new window.Notification(title, { body, tag: `amc-room-${id}`, renotify: true, lang: 'th' });
  } catch {
    return; // e.g. mobile Chrome only notifies through a service worker
  }
  n.onclick = () => {
    window.focus();
    n.close();
    openNotifiedRoom(id);
  };
  n.onclose = () => {
    if (notifyState.open.get(id) === n) notifyState.open.delete(id);
  };
  notifyState.open.set(id, n);
}

/** A notification for the room now on screen has done its job. */
function closeViewedNotification() {
  const id = viewingRoomId();
  const n = id && notifyState.open.get(id);
  if (!n) return;
  notifyState.open.delete(id);
  n.close();
}

/** Opens a notified room even when the list's search or filters would hide it. */
function openNotifiedRoom(id) {
  const s = appState.sessions.find((x) => x.id === id);
  if (!s) return toast('ห้องนี้ไม่อยู่ในรายการแล้ว', 'warn');
  if (!matchesFilters(s)) {
    ui.search = '';
    ui.project = 'ALL';
    ui.category = 'ALL';
    ui.pinnedOnly = false;
    const box = $('#search-input');
    if (box) box.value = '';
  }
  // On the overview a live room opens in its modal: the overview stays where it is.
  if (ui.view === 'grid' && s.lifecycle !== 'history') return Actions.openRoomModal(id);
  Actions.selectRoom(id);
}

/** Notification.requestPermission, promise or (older Safari) callback style. */
function requestNotifyPermission() {
  return new Promise((resolve) => {
    const r = window.Notification.requestPermission(resolve);
    if (r && typeof r.then === 'function') r.then(resolve, () => resolve(notifyPermission()));
  });
}

Object.assign(Actions, {
  /** Turning it on is the only place the browser is asked for permission (a click, a user gesture). */
  async toggleNotify() {
    if (notifyActive()) {
      ui.notify = false;
      savePrefs();
      renderSidebar();
      return toast('ปิดแจ้งเตือนแล้ว');
    }
    let perm = notifyPermission();
    if (perm === 'unsupported') return toast('เบราว์เซอร์นี้แจ้งเตือนไม่ได้ ลองเปิด dashboard ใน Chrome หรือ Edge', 'err');
    if (perm === 'default') {
      try {
        perm = await requestNotifyPermission();
      } catch {
        perm = notifyPermission();
      }
    }
    ui.notify = perm === 'granted';
    savePrefs();
    renderSidebar();
    if (perm === 'granted') return toast('เปิดแจ้งเตือนแล้ว จะเตือนเมื่อห้องรอคุณหรือทำเสร็จ');
    if (perm === 'denied') {
      return toast('เบราว์เซอร์บล็อกการแจ้งเตือนของหน้านี้ไว้ กดไอคอนหน้าช่อง URL เพื่ออนุญาต แล้วกดเปิดอีกครั้ง', 'warn');
    }
    toast('ยังไม่ได้อนุญาตการแจ้งเตือน กดเปิดอีกครั้งเมื่อพร้อม', 'warn');
  },
});

// Coming back to the window on a notified room closes its notification.
window.addEventListener('focus', closeViewedNotification);
document.addEventListener('visibilitychange', closeViewedNotification);
// Permission changed in the browser's site settings: redraw the bell.
try {
  navigator.permissions.query({ name: 'notifications' }).then((st) => {
    st.onchange = () => renderSidebar();
  }, () => {});
} catch {}

/* ---------- Dialogs ---------- */
$('#spawn-dialog').addEventListener('close', async () => {
  const dlg = $('#spawn-dialog');
  if (dlg.returnValue !== 'ok') return;
  const body = {
    room: $('#spawn-room').value.trim(),
    category: $('#spawn-category').value.trim() || 'Development',
    cwd: $('#spawn-cwd').value.trim(),
    goal: $('#spawn-goal').value.trim(),
    openTerminal: $('#spawn-open-wt').checked,
    autoRunClaude: $('#spawn-open-wt').checked,
    runHeadless: $('#spawn-headless').checked,
  };
  const r = await postJson('/api/session/spawn', body);
  if (!r.ok || !r.data.session) return toast(`สร้างห้องไม่สำเร็จ: ${r.data.error || r.status}`, 'err');
  ui.selectedId = r.data.session.id;
  ui.lifecycle = 'live';
  ui.view = 'focus';
  $('#spawn-room').value = '';
  $('#spawn-goal').value = '';
  toast(`เปิดห้อง "${r.data.session.room}" แล้ว`);
  renderAll();
});

$('#edit-dialog').addEventListener('close', async () => {
  const dlg = $('#edit-dialog');
  if (dlg.returnValue !== 'ok') return;
  const sessionId = $('#edit-session-id').value;
  const r = await postJson('/api/session/update', {
    sessionId,
    patch: {
      room: $('#edit-room-name').value.trim(),
      category: $('#edit-room-category').value.trim() || 'General',
      goal: $('#edit-room-goal').value.trim(),
    },
  });
  toast(r.ok ? 'บันทึกแล้ว' : 'บันทึกไม่สำเร็จ', r.ok ? 'ok' : 'err');
});

/* ---------- Search across sessions (roadmap 2) ---------- */
// Searches every transcript under ~/.claude/projects through GET /api/search (an index the server
// builds in the background). A snippet opens the shared transcript viewer at its entry.
const SEARCH_SCOPES = [
  ['people', 'คนพิมพ์'],
  ['automated', 'งานอัตโนมัติ'],
  ['all', 'ทั้งหมด'],
];
const SEARCH_ROLE = { u: 'คุณ', a: 'Claude', t: 'Tool' };
const SEARCH_PREF_KEY = 'amc.search.v1';
const gsearch = { q: '', scope: 'people', results: null, status: null, loading: false, error: null, seq: 0, timer: 0, poll: 0 };
try {
  const saved = JSON.parse(localStorage.getItem(SEARCH_PREF_KEY) || '{}');
  if (SEARCH_SCOPES.some(([k]) => k === saved.scope)) gsearch.scope = saved.scope;
} catch {}

function searchDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
}

/** The same date in a few characters, for a phone: the time today, else day and month (and year when not this one). */
function searchShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
  const opts = d.getFullYear() === now.getFullYear() ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: '2-digit' };
  return d.toLocaleDateString('th-TH', opts);
}

/** Snippet text with the match marked; `hl` is [start, length] in the text, from the server. */
function searchSnippetHtml(s) {
  const t = String(s.text || '');
  const [a, n] = Array.isArray(s.hl) ? s.hl : [0, 0];
  if (!Number.isInteger(a) || !Number.isInteger(n) || a < 0 || n <= 0 || a + n > t.length) return escapeHtml(t);
  return `${escapeHtml(t.slice(0, a))}<mark>${escapeHtml(t.slice(a, a + n))}</mark>${escapeHtml(t.slice(a + n))}`;
}

function searchIndexHtml(st) {
  if (!st) return '';
  if (!st.done) {
    return `${icon('spinner', 14)}<span>กำลังสร้างดัชนี… ${st.files}/${st.total || '?'} session</span>`;
  }
  return `<span title="อัปเดตเองทุกไม่กี่สิบวินาที">ค้นจาก ${Number(st.files).toLocaleString()} session</span>`;
}

function searchCardHtml(r) {
  const snippets = (r.snippets || [])
    .map(
      (s) => `
      <button class="gs-snip" ${act('openSearchHit', r.sessionId, s.offset)} title="เปิดอ่านตรงนี้">
        <span class="gs-role is-${escapeHtml(s.role)}">${escapeHtml(SEARCH_ROLE[s.role] || '')}</span>
        <span class="gs-snip-text ${s.role === 't' ? 'mono' : ''}">${searchSnippetHtml(s)}</span>
      </button>`
    )
    .join('');
  const count = `${r.moreMatches ? 'มากกว่า ' : ''}${Number(r.matchCount).toLocaleString()} ที่`;
  return `
    <article class="gs-card">
      <div class="gs-card-top">
        <span class="gs-card-title" title="${escapeHtml(r.title)}">${escapeHtml(r.title)}</span>
        <span class="gs-card-time" title="ล่าสุด ${escapeHtml(searchDate(r.modifiedAt))} · เริ่ม ${escapeHtml(searchDate(r.startedAt))}"><span class="gs-time-long">${escapeHtml(searchDate(r.modifiedAt))}</span><span class="gs-time-short">${escapeHtml(searchShortDate(r.modifiedAt))}</span></span>
      </div>
      <div class="gs-card-meta">
        <span class="gs-proj">${icon('folder', 14)}${escapeHtml(r.project)}</span>
        <span class="pill">${escapeHtml(count)}</span>
        ${r.automated ? '<span class="pill">งานอัตโนมัติ</span>' : ''}
        <span class="gs-path mono" title="${escapeHtml(r.cwd || '')}">${escapeHtml(r.cwd || '')}</span>
      </div>
      <div class="gs-snips">${snippets}</div>
      <div class="gs-card-foot">
        <button class="btn btn-ghost btn-sm" ${act('openSearchHit', r.sessionId, null)}>${icon('text', 14)}อ่านทั้ง session</button>
        <button class="btn btn-ghost btn-sm" ${act('copyResume', r.sessionId)} title="คัดลอกคำสั่ง แล้ววางใน terminal ที่โฟลเดอร์ ${escapeHtml(r.cwd || r.project)}">${icon('copy', 14)}คัดลอก claude --resume</button>
      </div>
    </article>`;
}

function searchResultsHtml() {
  const q = gsearch.q.trim();
  if (q.length < 2) {
    return `
      <div class="gs-empty">
        ${icon('search', 24)}
        <b>ค้นหาในทุก session ที่เคยคุยกับ Claude</b>
        <span>ค้นได้ทั้งภาษาไทยและอังกฤษ จากข้อความที่คุณพิมพ์ คำตอบของ Claude และคำสั่ง tool<br />กดข้อความในผลลัพธ์เพื่อเปิดอ่านตรงจุดนั้น</span>
      </div>`;
  }
  if (gsearch.error) return `<div class="gs-empty"><b>ค้นหาไม่สำเร็จ</b><span>${escapeHtml(gsearch.error)}</span></div>`;
  const r = gsearch.results;
  if (!r) return `<div class="gs-empty"><span>กำลังค้นหา…</span></div>`;
  const scopeLabel = (SEARCH_SCOPES.find(([k]) => k === r.scope) || ['', ''])[1];
  const building = r.indexing && !r.indexing.done ? '<p class="gs-note">ดัชนียังสร้างไม่เสร็จ ผลลัพธ์จะเพิ่มขึ้นเองเมื่อเสร็จ</p>' : '';
  if (!r.results.length) {
    const wider = r.scope !== 'all' ? `<button class="chip" ${act('searchScope', 'all')}>${icon('search', 14)}ลองค้นในทั้งหมด</button>` : '';
    return `${building}<div class="gs-empty"><b>ไม่พบ “${escapeHtml(r.q)}”</b><span>ใน session ${escapeHtml(scopeLabel)}</span>${wider}</div>`;
  }
  const more = r.total > r.results.length ? ` · แสดง ${r.results.length} รายการล่าสุด` : '';
  return `${building}<p class="gs-summary">พบใน ${r.total.toLocaleString()} session${more}</p>
    <div class="gs-list">${r.results.map(searchCardHtml).join('')}</div>`;
}

function renderSearch() {
  const el = $('#search-view');
  if (!el || ui.view !== 'search') return;
  // Built once, so typing keeps its focus and caret while results update below.
  if (!el.__built) {
    el.innerHTML = `
      <div class="gs-inner">
        <div class="gs-top"><h2 class="gs-title">ค้นหาบทสนทนา</h2><span class="gs-index" id="gs-index"></span></div>
        <label class="gs-field">
          ${icon('search', 18)}
          <span class="sr-only">ค้นหาในทุก session</span>
          <input id="gs-input" type="search" placeholder="เช่น webhook Venio หรือข้อความที่จำได้" autocomplete="off" spellcheck="false" maxlength="200" />
        </label>
        <div class="gs-scopes" id="gs-scopes" role="group" aria-label="ค้นใน"></div>
        <div id="gs-results" aria-live="polite"></div>
      </div>`;
    el.__built = true;
    $('#gs-input', el).value = gsearch.q;
  }
  setHTML(
    $('#gs-scopes', el),
    SEARCH_SCOPES.map(([k, label]) => `<button class="chip gs-chip" ${act('searchScope', k)} aria-pressed="${gsearch.scope === k}">${escapeHtml(label)}</button>`).join('')
  );
  setHTML($('#gs-index', el), searchIndexHtml((gsearch.results && gsearch.results.indexing) || gsearch.status));
  setHTML($('#gs-results', el), searchResultsHtml());
}

async function runSearch() {
  clearTimeout(gsearch.timer);
  clearTimeout(gsearch.poll);
  const q = gsearch.q.trim();
  const seq = ++gsearch.seq;
  if (q.length < 2) {
    Object.assign(gsearch, { results: null, error: null, loading: false });
    renderSearch();
    return;
  }
  gsearch.loading = true;
  if (gsearch.results && gsearch.results.q !== q) gsearch.results = null;
  renderSearch();
  const r = await getJson(`/api/search?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(gsearch.scope)}&limit=30`);
  if (seq !== gsearch.seq) return; // a newer search was started meanwhile
  gsearch.loading = false;
  if (r && r.ok) Object.assign(gsearch, { results: r, status: r.indexing, error: null });
  else Object.assign(gsearch, { results: null, error: (r && r.error) || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้' });
  renderSearch();
  // Results grow while the index is still being built: ask again shortly.
  if (r && r.ok && !r.indexing.done && ui.view === 'search') gsearch.poll = setTimeout(runSearch, 1500);
}

async function refreshSearchStatus() {
  clearTimeout(gsearch.poll);
  const r = await getJson('/api/search/status');
  if (!r || !r.ok) return;
  gsearch.status = r.indexing;
  renderSearch();
  if (!r.indexing.done && ui.view === 'search' && gsearch.q.trim().length < 2) gsearch.poll = setTimeout(refreshSearchStatus, 1500);
}

Object.assign(Actions, {
  openSearch() {
    ui.view = 'search';
    ui.panel = null;
    closePopover();
    savePrefs();
    renderAll();
    const input = $('#gs-input');
    if (input) input.focus({ preventScroll: true });
    if (gsearch.q.trim().length >= 2) runSearch();
    else refreshSearchStatus(); // also starts the index if it has not started yet
  },
  searchScope(scope) {
    if (!SEARCH_SCOPES.some(([k]) => k === scope)) return;
    gsearch.scope = scope;
    try {
      localStorage.setItem(SEARCH_PREF_KEY, JSON.stringify({ scope }));
    } catch {}
    renderSearch();
    runSearch();
  },
  async openSearchHit(sessionId, offset) {
    const r = gsearch.results && gsearch.results.results.find((x) => x.sessionId === sessionId);
    if (!r) return;
    const at = Number.isSafeInteger(offset) ? offset : null;
    await openTranscriptViewer(sessionId, { title: `${r.title} · ${r.project}`, at, mark: gsearch.results.q });
    // The page ends at the matching entry: also bring in what came right after it (the reply).
    if (at !== null && viewer.open && viewer.sessionId === sessionId && !viewer.newerDone) await Actions.viewerNewer();
  },
  async copyResume(sessionId) {
    if (!/^[0-9a-f-]{36}$/i.test(String(sessionId))) return;
    try {
      await navigator.clipboard.writeText(`claude --resume ${sessionId}`);
      toast('คัดลอกคำสั่งแล้ว วางใน terminal ที่โฟลเดอร์ของ session นี้');
    } catch {
      toast('คัดลอกไม่สำเร็จ', 'err');
    }
  },
});

document.addEventListener('input', (e) => {
  if (e.target.id !== 'gs-input') return;
  gsearch.q = e.target.value || '';
  clearTimeout(gsearch.timer);
  gsearch.timer = setTimeout(runSearch, 250);
});
document.addEventListener('keydown', (e) => {
  if (e.target.id === 'gs-input' && e.key === 'Enter') runSearch();
});
// Reopened on the search view (the view is a saved preference): show the index state.
if (ui.view === 'search') setTimeout(refreshSearchStatus, 0);

/* ---------- Gora desk: rules (pure; test/gora-desk-ui.test.js runs this block in node) ---------- */
const GORA_STEPS = [
  { kind: 'investigate', label: 'หา root cause', hint: 'ไล่หาต้นเหตุพร้อมหลักฐาน ไม่แก้โค้ด' },
  { kind: 'plan', label: 'เสนอวิธีแก้', hint: 'เสนอทางแก้ ไฟล์ที่ต้องแก้ ความเสี่ยง และวิธีตรวจ ไม่แก้โค้ด' },
  { kind: 'fix', label: 'เริ่มแก้ไข', hint: 'แก้บน branch ใหม่ รันเทส แล้วรายงาน ไม่ push' },
];
const GORA_STATE_LABEL = { running: 'กำลังทำ', answered: 'ตอบแล้ว', failed: 'ไม่สำเร็จ' };

/** Card key -> the room that holds it, read from each room's `card` (a live room wins). */
function goraHolders(sessions) {
  const map = new Map();
  for (const s of sessions || []) {
    const key = s && s.card && s.card.key;
    if (!key) continue;
    const prev = map.get(key);
    if (!prev || (prev.lifecycle === 'history' && s.lifecycle !== 'history')) map.set(key, s);
  }
  return map;
}

/** A status category as one of three tones: 'todo', 'work' or 'done'. */
function goraCategory(key) {
  const k = String(key || '').toLowerCase().replace(/-/g, '_');
  return k === 'to_do' || k === 'new' ? 'todo' : k === 'done' ? 'done' : 'work';
}
const GORA_TONE_RANK = { todo: 0.01, work: 0.5, done: 0.99 };

/**
 * The board, left to right: the columns of each shown project's board (empty ones too, as Gora
 * draws them) merged by name, then a column for any status no board column holds, placed by its
 * category. Each column keeps its cards in the order given (Gora's rank) and takes the tone of
 * its first card's category, else of its place on the board.
 */
function goraBoardColumns(cards, boards = {}, projects = []) {
  const cols = new Map();
  const column = (name, rank, tone) => {
    const id = name.trim().toLowerCase();
    let col = cols.get(id);
    if (!col) cols.set(id, (col = { id, name: name.trim(), rank, tone, cards: [] }));
    else col.rank = Math.min(col.rank, rank);
    return col;
  };
  const at = (b, i) => (b.columns.length > 1 ? i / (b.columns.length - 1) : 0);
  const placeTone = (b, i) => (i === 0 ? 'todo' : i === b.columns.length - 1 ? 'done' : 'work');
  for (const p of projects) {
    const b = boards[p];
    if (b && Array.isArray(b.columns)) b.columns.forEach((c, i) => column(c.name, at(b, i), placeTone(b, i)));
  }
  for (const card of cards || []) {
    const b = boards[card.projectKey];
    const i = b && Array.isArray(b.columns) ? b.columns.findIndex((c) => (c.statusKeys || []).includes(card.statusKey)) : -1;
    const tone = goraCategory(card.statusCategoryKey);
    const col =
      i >= 0
        ? column(b.columns[i].name, at(b, i), tone)
        : column(card.statusName || card.statusKey || 'ไม่ทราบสถานะ', GORA_TONE_RANK[tone], tone);
    if (!col.cards.length) col.tone = tone;
    col.cards.push(card);
  }
  return [...cols.values()].sort((a, b) => a.rank - b.rank);
}

/** Whether a card is in the sprint filter's choice: '@active', '@all', '@none' or 's:<name>'. */
function goraInSprint(card, sprint = '@all', running = new Set()) {
  if (sprint === '@all') return true;
  if (sprint === '@none') return !card.sprintName;
  if (sprint === '@active') return Boolean(card.sprintName) && running.has(card.sprintName);
  return sprint === `s:${card.sprintName || ''}`;
}

/**
 * The sprint filter's choices, each with its card count: the running sprints (named), every
 * card, each other sprint in the order the cards name them, and the cards in no sprint.
 */
function goraSprintOptions(cards, running = new Set()) {
  const list = cards || [];
  const active = list.filter((c) => goraInSprint(c, '@active', running));
  const others = new Map();
  let none = 0;
  for (const c of list) {
    if (!c.sprintName) none += 1;
    else if (!running.has(c.sprintName)) others.set(c.sprintName, (others.get(c.sprintName) || 0) + 1);
  }
  const out = [];
  if (active.length) {
    const names = [...new Set(active.map((c) => c.sprintName))].join(', ');
    out.push({ value: '@active', label: `${names} · กำลังวิ่ง`, count: active.length });
  }
  out.push({ value: '@all', label: 'ทุก sprint', count: list.length });
  for (const [name, count] of others) out.push({ value: `s:${name}`, label: name, count });
  if (none) out.push({ value: '@none', label: 'ไม่อยู่ใน sprint', count: none });
  return out;
}

/** The board opens on the running sprint, like Gora's, when any of my cards is in one. */
function goraDefaultSprint(cards, running = new Set()) {
  return (cards || []).some((c) => goraInSprint(c, '@active', running)) ? '@active' : '@all';
}

/** The cards the board shows: by project, sprint, "มีห้องรับผิดชอบ", and text in the key or summary. */
function goraFilterCards(cards, { q = '', project = 'ALL', held = false, sprint = '@all' } = {}, holders = new Map(), running = new Set()) {
  const query = String(q).trim().toLowerCase();
  return (cards || []).filter((c) => {
    if (project !== 'ALL' && c.projectKey !== project) return false;
    if (!goraInSprint(c, sprint, running)) return false;
    if (held && !holders.has(c.key)) return false;
    return !query || `${c.key} ${c.summary || ''}`.toLowerCase().includes(query);
  });
}

/** Why a step cannot be sent now ('' when it can), the way the server would refuse it. */
function goraStepBlock(room, run) {
  if (!run || !run.sessionId || !room) return 'ยังไม่มีห้องรับผิดชอบการ์ดนี้ เลือกห้องหรือเปิดห้องใหม่ก่อน';
  if (room.lifecycle === 'history') return 'ห้องของการ์ดนี้ปิดไปแล้ว กู้คืนห้องหรือเลือกห้องอื่น';
  if (!(room.pid || room.paneId || room.wrapperConnected)) return 'ห้องนี้ยังไม่มี terminal รอให้ Claude ในแท็บพร้อมก่อน';
  const mirrored = room.card && room.card.key === run.key ? room.card.state : null;
  if (mirrored === 'running' || (run.steps || []).some((s) => s.state === 'running')) return 'Claude กำลังทำขั้นนี้อยู่ รอคำตอบก่อน';
  if (room.status === 'working' || room.status === 'needs_input') return 'ห้องนี้กำลังทำงานหรือรอคำตอบอยู่ รอให้ว่างก่อน';
  return '';
}

/** Posting a step a second time is said out loud. */
function goraPostLabel(step) {
  return step && step.comment ? 'ส่งอีกครั้ง' : 'ส่งเป็น comment';
}

/** A room's card in a few words, e.g. "VENIO-3 · หา root cause · กำลังทำ". */
function goraCardChipText(card) {
  if (!card || !card.key) return '';
  return [card.key, card.stepLabel, card.state ? GORA_STATE_LABEL[card.state] || card.state : ''].filter(Boolean).join(' · ');
}
/* ---------- Gora desk ---------- */

ICON_PATHS.ticket =
  '<path d="M4 9V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6z"/><path d="M14.5 5.5v2M14.5 11v2M14.5 16.5v2"/>';
ICON_PATHS.bug = '<path d="M9 7.5a3 3 0 0 1 6 0"/><rect x="7" y="7.5" width="10" height="12" rx="5"/><path d="M12 11v8.5M3.5 13H7M17 13h3.5M4.5 8.5 7 10M19.5 8.5 17 10M4.5 18.5 7 16.5M19.5 18.5 17 16.5"/>';
ICON_PATHS.bookmark = '<path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z"/>';
ICON_PATHS.checkSquare = '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.5 2.5 4.5-5"/>';
ICON_PATHS.chevronUp = '<path d="m6 15 6-6 6 6"/>';
ICON_PATHS.chevronsUp = '<path d="m6 18 6-6 6 6M6 12l6-6 6 6"/>';
ICON_PATHS.chevronsDown = '<path d="m6 6 6 6 6-6M6 12l6 6 6-6"/>';
ICON_PATHS.equal = '<path d="M5 9.5h14M5 14.5h14"/>';

const gora = {
  status: null, // { configured, me, webBase } once read
  statusLoading: false,
  statusError: false,
  setupError: '',
  list: null, // { cards, fetchedAt }
  listLoading: false,
  listError: null,
  listSeq: 0,
  q: '',
  project: 'ALL',
  held: false,
  sprint: null, // null: the board's default (the running sprint when I have cards in it)
  openKey: null,
  detail: null, // { card, comments, run, folder } of the open card
  detailLoading: false,
  detailError: null,
  detailSeq: 0,
  detailSig: null, // what the live snapshot said about the open card when it was read
  picking: false, // the room picker is open on a card that already has a room
  roomPick: '',
  busy: false,
  posting: false,
  post: null, // { key, stepId, again } while the post dialog is open
  expanded: new Set(), // step ids whose full answer is shown
  fullComments: new Set(), // long comments opened in full
  notes: new Map(), // card key -> unsent words for a step
  folders: new Map(), // card key -> folder typed for a new room
};

const goraCardUrl = (key) => `/api/gora/cards/${encodeURIComponent(key)}`;

async function goraLoadStatus() {
  if (gora.statusLoading) return;
  gora.statusLoading = true;
  const r = await getJson('/api/gora/status');
  gora.statusLoading = false;
  gora.statusError = !(r && r.ok);
  if (r && r.ok) gora.status = { configured: r.configured, me: r.me, webBase: r.webBase };
  renderGora();
  if (gora.status && gora.status.configured) {
    goraLoadCards(false);
    if (gora.openKey) goraLoadCard(gora.openKey);
  }
}

async function goraLoadCards(refresh) {
  const seq = ++gora.listSeq;
  gora.listLoading = true;
  renderGora();
  const r = await getJson(`/api/gora/cards${refresh ? '?refresh=1' : ''}`);
  if (seq !== gora.listSeq) return; // a newer load is on its way
  gora.listLoading = false;
  if (r && r.ok) Object.assign(gora, { list: r, listError: null });
  else gora.listError = (r && r.error) || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้';
  renderGora();
}

async function goraLoadCard(key, refresh = false) {
  const seq = ++gora.detailSeq;
  gora.detailLoading = true;
  renderGora();
  const r = await getJson(`${goraCardUrl(key)}${refresh ? '?refresh=1' : ''}`);
  if (seq !== gora.detailSeq || gora.openKey !== key) return;
  gora.detailLoading = false;
  if (r && r.ok) Object.assign(gora, { detail: r, detailError: null });
  else gora.detailError = (r && r.error) || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้';
  gora.detailSig = goraSig(key);
  renderGora();
}

/** What the live snapshot says about the open card's room; a change means its run moved on. */
function goraSig(key) {
  const holder = goraHolders(appState.sessions).get(key) || null;
  const runRoomId = gora.detail && gora.detail.run ? gora.detail.run.sessionId : null;
  const runRoom = runRoomId ? appState.sessions.find((s) => s.id === runRoomId) : null;
  return JSON.stringify([holder && holder.id, holder && holder.card, runRoomId, runRoom ? runRoom.lifecycle : null]);
}

function goraRoomOf(run) {
  return run && run.sessionId ? appState.sessions.find((s) => s.id === run.sessionId) || null : null;
}

function goraStepPill(label, state) {
  const cls = { running: 's-work', answered: 's-done', failed: 's-hold' }[state] || '';
  return `<span class="pill ${cls}">${state === 'running' ? icon('spinner', 12) : ''}${escapeHtml(label)}${state ? ` · ${escapeHtml(GORA_STATE_LABEL[state] || state)}` : ''}</span>`;
}

const GORA_TYPES = [
  { re: /bug|defect/i, glyph: 'bug', tone: 't-bug' },
  { re: /story/i, glyph: 'bookmark', tone: 't-story' },
  { re: /task/i, glyph: 'checkSquare', tone: 't-task' },
  { re: /incident|production|issue/i, glyph: 'alert', tone: 't-issue' },
  { re: /request/i, glyph: 'text', tone: 't-request' },
  { re: /epic/i, glyph: 'flag', tone: 't-epic' },
];
const GORA_PRIORITY = {
  highest: ['chevronsUp', 'p-high'],
  critical: ['chevronsUp', 'p-high'],
  blocker: ['chevronsUp', 'p-high'],
  high: ['chevronUp', 'p-high'],
  medium: ['equal', 'p-mid'],
  low: ['chevronDown', 'p-low'],
  lowest: ['chevronsDown', 'p-low'],
};

function goraTypeIcon(c) {
  const t = GORA_TYPES.find((x) => x.re.test(`${c.typeKey || ''} ${c.typeName || ''}`)) || { glyph: 'ticket', tone: '' };
  const name = escapeHtml(c.typeName || c.typeKey || 'ไม่ทราบประเภท');
  return `<span class="gb-type ${t.tone}" role="img" aria-label="${name}" title="${name}">${icon(t.glyph, 12, 'stroke-width="2.2"')}</span>`;
}

function goraPriorityIcon(c) {
  if (!c.priorityName && !c.priorityKey) return '';
  const p = GORA_PRIORITY[String(c.priorityKey || '').toLowerCase()] || ['equal', ''];
  const name = escapeHtml(`ความสำคัญ ${c.priorityName || c.priorityKey}`);
  return `<span class="gb-prio ${p[1]}" role="img" aria-label="${name}" title="${name}">${icon(p[0], 15, 'stroke-width="2.4"')}</span>`;
}

function goraStatusPill(c) {
  if (!c.statusName) return '';
  const tone = { done: 's-done', work: 's-work' }[goraCategory(c.statusCategoryKey)] || '';
  return `<span class="pill ${tone}">${escapeHtml(c.statusName)}</span>`;
}

function goraBoardCardHtml(c, room) {
  const mirror = room && room.card && room.card.key === c.key ? room.card : null;
  const holder = room
    ? `<span class="gb-room">${icon('terminal', 12)}<span class="gd-room-name">${escapeHtml(room.room)}</span>${
        mirror && mirror.stepLabel ? goraStepPill(mirror.stepLabel, mirror.state) : ''
      }${room.lifecycle === 'history' ? '<span class="pill">ห้องปิดแล้ว</span>' : ''}</span>`
    : '';
  const updated = c.updatedAt ? new Date(c.updatedAt).toLocaleString('th-TH') : '';
  return `<button class="gb-card" ${act('goraOpen', c.key)} aria-current="${gora.openKey === c.key}">
      <span class="gb-sum">${escapeHtml(c.summary)}</span>
      ${holder}
      <span class="gb-foot">${goraTypeIcon(c)}<span class="gd-key">${escapeHtml(c.key)}</span>${goraPriorityIcon(c)}<time class="gd-time" datetime="${escapeHtml(c.updatedAt || '')}" title="อัปเดตล่าสุด ${escapeHtml(updated)}">${escapeHtml(relTime(c.updatedAt))}</time></span>
    </button>`;
}

/** What the board shows now: the sprint in effect, its choices, and the columns of the cards that pass. */
function goraBoardState() {
  const cards = (gora.list && gora.list.cards) || [];
  const boards = (gora.list && gora.list.boards) || {};
  const running = new Set(Object.values(boards).flatMap((b) => b.sprints || []));
  const holders = goraHolders(appState.sessions);
  const inProject = goraFilterCards(cards, { project: gora.project });
  const sprints = goraSprintOptions(inProject, running);
  const sprint = sprints.some((o) => o.value === gora.sprint) ? gora.sprint : goraDefaultSprint(inProject, running);
  const scoped = goraFilterCards(inProject, { sprint }, holders, running);
  const projects = [...new Set(scoped.map((c) => c.projectKey).filter(Boolean))];
  if (gora.project !== 'ALL' && !projects.includes(gora.project)) projects.push(gora.project);
  const shown = goraFilterCards(scoped, { q: gora.q, held: gora.held }, holders);
  return { cards, sprints, sprint, holders, scoped, shown, columns: goraBoardColumns(shown, boards, projects) };
}

function renderGoraBoard() {
  const board = $('#gd-cards');
  if (!board) return;
  if (!gora.list) {
    setHTML($('#gd-list-note'), '');
    setHTML(
      board,
      gora.listError
        ? `<div class="empty-list">โหลดการ์ดไม่สำเร็จ<br>${escapeHtml(gora.listError)}<br><button class="btn btn-sm" ${act('goraRefresh')}>ลองอีกครั้ง</button></div>`
        : '<div class="empty-list">กำลังโหลดการ์ดจาก Gora…</div>'
    );
    return;
  }
  const v = goraBoardState();
  setHTML(
    $('#gd-sprint'),
    v.sprints
      .map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === v.sprint ? 'selected' : ''}>${escapeHtml(`${o.label} (${o.count})`)}</option>`)
      .join('')
  );
  const note = [
    gora.listError ? `<span class="gd-err">โหลดใหม่ไม่สำเร็จ: ${escapeHtml(gora.listError)}</span>` : '',
    !v.cards.length
      ? 'ไม่มีการ์ดที่เปิดอยู่ซึ่ง assign ให้คุณ'
      : !v.shown.length
        ? 'ไม่พบการ์ดที่ตรงกับตัวกรอง'
        : v.shown.length < v.cards.length
          ? `แสดง ${v.shown.length} จาก ${v.cards.length} การ์ด`
          : `${v.cards.length} การ์ด`,
  ].filter(Boolean);
  setHTML($('#gd-list-note'), note.join(' · '));
  setHTML(
    board,
    v.columns
      .map(
        (col) => `<section class="gb-col is-${col.tone}" aria-label="${escapeHtml(`${col.name} ${col.cards.length} การ์ด`)}">
          <h3 class="gb-col-head"><span class="gb-dot" aria-hidden="true"></span><span class="gb-col-name">${escapeHtml(col.name)}</span><span class="gb-count">${col.cards.length}</span></h3>
          <div class="gb-col-body">${col.cards.map((c) => goraBoardCardHtml(c, v.holders.get(c.key))).join('') || '<p class="gb-empty">ไม่มีการ์ด</p>'}</div>
        </section>`
      )
      .join('')
  );
}

function goraSetupHtml() {
  const web = (gora.status && gora.status.webBase) || 'https://gora.go5.li';
  return `
    <section class="auto-card gd-setup" aria-labelledby="gd-setup-title">
      <div class="auto-head">${icon('ticket', 16)}<span id="gd-setup-title">เชื่อมกับ Gora</span></div>
      <p class="gd-setup-text">แท็บนี้ดึงการ์ดที่ assign ให้คุณจาก Gora ให้ส่งต่อให้ห้อง Claude ทำทีละขั้น แล้วโพสต์คำตอบเป็น comment บนการ์ด เฉพาะเมื่อคุณกดยืนยันเท่านั้น</p>
      <ol class="gd-setup-steps">
        <li>เปิด <a href="${escapeHtml(web)}" target="_blank" rel="noopener noreferrer">Gora</a> แล้วสร้าง Personal access token</li>
        <li>วาง token ด้านล่างแล้วกด "เชื่อมต่อ"</li>
      </ol>
      <div class="gd-pick-row">
        <input id="gd-token" class="gd-input mono" type="password" placeholder="วาง token ที่นี่" autocomplete="off" spellcheck="false" aria-label="Gora personal access token" />
        <button class="btn btn-primary" ${act('goraSaveToken')} ${gora.busy ? 'disabled' : ''}>${gora.busy ? 'กำลังตรวจ…' : 'เชื่อมต่อ'}</button>
      </div>
      ${gora.setupError ? `<p class="gd-err" role="alert">${escapeHtml(gora.setupError)}</p>` : ''}
      <p class="gd-hint">token เก็บไว้ในเครื่องนี้เท่านั้น (gora.json ในโฟลเดอร์ข้อมูลของ Mission Control) และไม่ถูกส่งมาที่เบราว์เซอร์</p>
    </section>`;
}

function goraToolsHtml() {
  const st = gora.status;
  if (!st || !st.configured) return '';
  const updated = gora.list ? `อัปเดต ${autoTime(gora.list.fetchedAt)}` : '';
  return `
    <span class="pill s-done" title="token ของ ${escapeHtml(st.me ? st.me.name : '')}">${icon('check', 12)}เชื่อม Gora ในชื่อ ${escapeHtml(st.me ? st.me.name : '')}</span>
    <span class="auto-updated">${escapeHtml(updated)}</span>
    <button class="icon-btn icon-btn-sm" ${act('goraRefresh')} aria-label="โหลดการ์ดใหม่จาก Gora" title="โหลดการ์ดใหม่จาก Gora">${icon(gora.listLoading ? 'spinner' : 'refresh', 16)}</button>
    <button class="btn btn-ghost btn-sm" ${act('goraSignOut')}>ออกจาก Gora</button>`;
}

/** Gora's text: its own HTML when the server drew it from the stored doc, else plain paragraphs. */
function goraDocHtml(html, text) {
  if (html) return `<div class="gd-doc">${html}</div>`;
  const paras = String(text || '').trim().split(/\n{2,}/).filter(Boolean);
  return paras.length ? `<div class="gd-doc">${paras.map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('')}</div>` : '';
}

function goraCrumbsHtml(c) {
  const link = c.url
    ? `<a class="gd-key-link" href="${escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer" title="เปิดการ์ดใน Gora">${escapeHtml(c.key)}${icon('link', 13)}</a>`
    : `<span class="gd-key">${escapeHtml(c.key || '')}</span>`;
  return `${c.typeKey || c.typeName ? goraTypeIcon(c) : ''}${link}${goraStatusPill(c)}`;
}

function goraDetailsHtml(c) {
  const when = (iso) => (iso ? `<time datetime="${escapeHtml(iso)}" title="${escapeHtml(new Date(iso).toLocaleString('th-TH'))}">${escapeHtml(autoTime(iso, true))}</time>` : '');
  const rows = [
    ['สถานะ', goraStatusPill(c)],
    ['ความสำคัญ', c.priorityName ? `${goraPriorityIcon(c)}${escapeHtml(c.priorityName)}` : ''],
    ['ประเภท', c.typeName ? `${goraTypeIcon(c)}${escapeHtml(c.typeName)}` : ''],
    ['Sprint', escapeHtml(c.sprintName || '')],
    ['การ์ดแม่', c.parentKey ? `<span><span class="gd-key">${escapeHtml(c.parentKey)}</span> ${escapeHtml(c.parentSummary || '')}</span>` : ''],
    ['โปรเจกต์', escapeHtml(c.projectName || c.projectKey || '')],
    ['อัปเดต', when(c.updatedAt)],
    ['สร้าง', when(c.createdAt)],
  ].filter(([, value]) => value);
  return `<div class="gc-box-title">รายละเอียด</div><dl class="gc-dl">${rows.map(([k, value]) => `<dt>${k}</dt><dd>${value}</dd>`).join('')}</dl>`;
}

function goraRoomHtml(d, run, room) {
  const key = d.card.key;
  const busyAttr = gora.busy ? 'disabled' : '';
  if (room && !gora.picking) {
    const st = roomState(room);
    const running = (run.steps || []).some((s) => s.state === 'running');
    return `
      <div class="gd-section">
        <div class="gd-label">ห้องที่รับผิดชอบ</div>
        <div class="gd-room">
          <span class="avatar ${st.key === 'idle' ? '' : `s-${st.key}`}" role="img" aria-label="${escapeHtml(st.label)}">${icon(st.glyph, 18)}</span>
          <span class="gd-room-text"><b>${escapeHtml(room.room)}</b><span class="mono" title="${escapeHtml(room.cwd || '')}">${escapeHtml(room.cwd || '')}</span></span>
          <span class="pill ${st.key === 'idle' || st.key === 'closed' ? '' : `s-${st.key}`}">${escapeHtml(st.label)}</span>
        </div>
        <div class="gd-actions">
          <button class="btn btn-sm" ${act('goraOpenChat', room.id)}>${icon('text', 14)}เปิดแชทห้องนี้</button>
          <button class="btn btn-ghost btn-sm" ${act('goraPick', true)} ${running ? 'disabled title="รอให้ขั้นที่กำลังทำจบก่อน"' : ''}>เปลี่ยนห้อง</button>
        </div>
      </div>`;
  }
  const live = appState.sessions
    .filter((s) => s.lifecycle !== 'history')
    .sort((a, b) => String(a.room || '').localeCompare(String(b.room || ''), 'th'));
  const options = live
    .map((s) => {
      const holds = s.card && s.card.key && s.card.key !== key ? ` · ถือ ${s.card.key}` : '';
      return `<option value="${escapeHtml(s.id)}">${escapeHtml(`${s.room}${s.project ? ` · ${s.project}` : ''}${holds}`)}</option>`;
    })
    .join('');
  const lost = run && run.sessionId && !room ? '<p class="gd-hint">ห้องเดิมของการ์ดนี้ไม่อยู่แล้ว เลือกห้องใหม่</p>' : '';
  return `
    <div class="gd-section">
      <div class="gd-label">ให้ห้องไหนทำการ์ดนี้</div>
      ${lost}
      <div class="gd-pick-row">
        <select id="gd-room-pick" class="pop-select" data-change-act="goraPickRoom" aria-label="ห้องที่เปิดอยู่" ${live.length ? '' : 'disabled'}>
          <option value="">${live.length ? 'เลือกห้องที่เปิดอยู่…' : 'ยังไม่มีห้องที่เปิดอยู่'}</option>${options}
        </select>
        <button class="btn btn-sm" ${act('goraBind', key)} ${busyAttr}>ใช้ห้องนี้</button>
      </div>
      <div class="gd-pick-row">
        <input id="gd-folder" class="gd-input mono" type="text" placeholder="โฟลเดอร์โปรเจกต์ เช่น C:\\Repo\\venio" aria-label="โฟลเดอร์สำหรับห้องใหม่" spellcheck="false" autocomplete="off" />
        <button class="btn btn-sm btn-primary" ${act('goraOpenRoom', key)} ${busyAttr}>${icon('plus', 14)}เปิดห้องใหม่</button>
      </div>
      <p class="gd-hint">ห้องใหม่จะเปิดแท็บ terminal ในโฟลเดอร์นี้แล้วรัน claude ให้ โฟลเดอร์จะถูกจำไว้สำหรับการ์ดในโปรเจกต์เดียวกัน</p>
      ${gora.picking ? `<div><button class="btn btn-ghost btn-sm" ${act('goraPick', false)}>ยกเลิก</button></div>` : ''}
    </div>`;
}

function goraStepHtml(key, s, room) {
  const label = s.kind === 'ask' ? 'สั่งเอง' : (GORA_STEPS.find((x) => x.kind === s.kind) || { label: s.kind }).label;
  const when = [`ส่ง ${autoTime(s.sentAt, true)}`, s.answeredAt ? `ตอบ ${autoTime(s.answeredAt, true)}` : ''].filter(Boolean).join(' · ');
  const note = s.note ? `<p class="gd-step-note">${escapeHtml(s.note)}</p>` : '';
  let body;
  if (s.state === 'running') {
    body = `<p class="gd-hint">Claude กำลังทำในห้อง ${escapeHtml(room ? room.room : '')} คำตอบจะขึ้นที่นี่เมื่อจบรอบ</p>
      <div class="gd-actions"><button class="btn btn-ghost btn-sm" ${act('goraCancel', key, s.id)} title="ใช้เมื่อขั้นนี้ค้าง เช่น ข้อความยังไม่ถูกส่งใน terminal">ยกเลิกขั้นนี้</button></div>`;
  } else if (s.state === 'failed') {
    body = `<p class="gd-err">${escapeHtml(s.error || 'ไม่สำเร็จ')}</p>`;
  } else {
    const expanded = gora.expanded.has(s.id);
    const posted = s.comment
      ? `<span class="gd-posted">${icon('check', 14)}ส่งเป็น comment แล้ว ${escapeHtml(autoTime(s.comment.postedAt, true))}</span>`
      : '';
    body = `
      <div class="gd-label">ร่าง comment</div>
      <div class="gd-md">${renderMarkdown(s.draft || '')}</div>
      <div class="gd-actions">
        <button class="btn btn-sm ${s.comment ? '' : 'btn-primary'}" ${act('goraOpenPost', key, s.id)}>${icon('send', 14)}${escapeHtml(goraPostLabel(s))}</button>
        <button class="btn btn-ghost btn-sm" ${act('goraToggleAnswer', s.id)} aria-expanded="${expanded}">${expanded ? 'ซ่อนคำตอบเต็ม' : 'ดูคำตอบเต็มของ Claude'}</button>
        ${posted}
      </div>
      ${expanded ? `<div class="gd-md gd-answer">${renderMarkdown(s.answer || '')}</div>` : ''}`;
  }
  return `<article class="gd-step"><div class="gd-step-head">${goraStepPill(label, s.state)}<span class="gd-step-time">${escapeHtml(when)}</span></div>${note}${body}</article>`;
}

function goraHistoryHtml(key, run, room) {
  const steps = run && run.steps ? run.steps.slice().reverse() : [];
  if (!steps.length) return '';
  return `<section class="gd-section"><h3 class="gc-label">${icon('spark', 16)}งานของ Claude บนการ์ดนี้<span class="gb-count">${steps.length}</span></h3>${steps
    .map((s) => goraStepHtml(key, s, room))
    .join('')}</section>`;
}

/** Initials on a colour picked from the name, the way Gora and Jira mark who wrote a comment. */
function goraAvatar(name, bot) {
  if (bot) return `<span class="gc-avatar is-bot" aria-hidden="true">${icon('spark', 15)}</span>`;
  const initials = String(name)
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => [...w.replace(/^[เแโใไ]/, '')][0] || '')
    .join('')
    .toUpperCase();
  let hue = 0;
  for (const ch of String(name)) hue = (hue * 31 + ch.codePointAt(0)) % 360;
  return `<span class="gc-avatar" style="--h:${hue}" aria-hidden="true">${escapeHtml(initials)}</span>`;
}

const GORA_LONG_COMMENT = 900; // characters of text: longer comments open folded

function goraCommentHtml(c, i) {
  const name = c.authorName || 'ไม่ทราบชื่อ';
  const id = c.id || `i${i}`;
  const long = String(c.text || '').length > GORA_LONG_COMMENT;
  const full = !long || gora.fullComments.has(id);
  const created = c.createdAt ? new Date(c.createdAt).toLocaleString('th-TH') : '';
  return `<article class="gc-comment">
      ${goraAvatar(name, c.authorIsServiceAccount)}
      <div class="gc-c-main">
        <div class="gc-c-head"><b>${escapeHtml(name)}</b>${c.authorIsServiceAccount ? '<span class="pill">บอท</span>' : ''}<time datetime="${escapeHtml(c.createdAt || '')}" title="${escapeHtml(created)}">${escapeHtml(autoTime(c.createdAt, true))}</time></div>
        <div class="gc-c-body${full ? '' : ' is-folded'}">${goraDocHtml(c.html, c.text) || '<p class="gd-hint">(ว่าง)</p>'}</div>
        ${long ? `<button class="btn btn-ghost btn-sm gc-c-more" ${act('goraToggleComment', id)} aria-expanded="${full}">${full ? 'ย่อคอมเมนต์' : 'อ่านทั้งหมด'}</button>` : ''}
      </div>
    </article>`;
}

function goraCommentsHtml(d) {
  const list = d.comments || [];
  const total = Number.isFinite(d.card.commentCount) ? d.card.commentCount : list.length;
  const more =
    total > list.length
      ? `<a class="md-link gd-more" href="${escapeHtml(d.card.url)}" target="_blank" rel="noopener noreferrer">ที่นี่แสดง ${list.length} รายการล่าสุด ดูทั้ง ${total} รายการใน Gora</a>`
      : '';
  return `<section class="gd-section"><h3 class="gc-label">คอมเมนต์${total ? `<span class="gb-count">${total}</span>` : ''}</h3>${
    list.map(goraCommentHtml).join('') || '<p class="gd-hint">ยังไม่มีคอมเมนต์</p>'
  }${more}</section>`;
}

/**
 * The open card, over the board. It lives on <body> (like the room modal) because .work's
 * backdrop-filter would hold a fixed panel inside the work surface.
 */
function goraPanel() {
  let panel = $('#gd-card');
  if (panel) return panel;
  const scrim = document.createElement('div');
  scrim.id = 'gd-scrim';
  scrim.className = 'scrim is-gora';
  scrim.hidden = true;
  scrim.setAttribute('aria-hidden', 'true');
  scrim.setAttribute('data-act', 'goraBack');
  panel = document.createElement('section');
  panel.id = 'gd-card';
  panel.className = 'gc-panel';
  panel.hidden = true;
  panel.tabIndex = -1;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'gd-title');
  panel.innerHTML = `
    <header class="gc-top">
      <div class="gc-top-row">
        <div class="gc-crumbs" id="gd-crumbs"></div>
        <button class="icon-btn icon-btn-sm" ${act('goraReloadCard')} aria-label="โหลดการ์ดนี้ใหม่จาก Gora" title="โหลดการ์ดนี้ใหม่จาก Gora">${icon('refresh', 16)}</button>
        <button class="icon-btn" ${act('goraBack')} aria-label="ปิด" title="ปิด (Esc)">${icon('x', 18)}</button>
      </div>
      <h2 class="gc-title" id="gd-title"></h2>
    </header>
    <div class="gc-body">
      <div class="gc-main">
        <section class="gd-section" id="gd-desc"></section>
        <div id="gd-history"></div>
        <div id="gd-comments"></div>
      </div>
      <aside class="gc-side" aria-label="รายละเอียดและการสั่ง Claude">
        <div class="gc-box" id="gd-details"></div>
        <div class="gc-box" id="gd-claude">
          <div class="gc-box-title">${icon('spark', 15)}สั่ง Claude</div>
          <div id="gd-room"></div>
          <div class="gd-section" id="gd-steps" hidden>
            <div class="gd-label">ขั้นต่อไป</div>
            <div class="gd-actions" id="gd-step-btns"></div>
            <textarea id="gd-note" class="gd-note" rows="3" maxlength="2000" aria-label="ข้อความถึง Claude" placeholder="ข้อความเพิ่มเติม เช่น เน้นไฟล์ไหน หรือคำสั่งของคุณเอง"></textarea>
            <p class="gd-hint" id="gd-step-hint"></p>
          </div>
        </div>
      </aside>
    </div>`;
  document.body.append(scrim, panel);
  return panel;
}

/** Shows or hides the card panel; the page behind it leaves the tab order while it is open. */
function goraShowPanel(open) {
  const panel = open ? goraPanel() : $('#gd-card');
  if (!panel || panel.hidden === !open) return;
  panel.hidden = !open;
  $('#gd-scrim').hidden = !open;
  $('.shell').inert = open;
  if (open) {
    $('.gc-main', panel).scrollTop = 0;
    $('.gc-side', panel).scrollTop = 0;
    panel.focus({ preventScroll: true });
  }
}

function renderGoraCard() {
  const key = gora.openKey;
  const open = ui.view === 'gora' && Boolean(key) && Boolean(gora.status && gora.status.configured);
  goraShowPanel(open);
  if (!open) return;
  const panel = $('#gd-card');
  const d = gora.detail && gora.detail.card && gora.detail.card.key === key ? gora.detail : null;
  // The board already knows the card's head: show it while the rest loads.
  const head = (d && d.card) || (gora.list && gora.list.cards.find((c) => c.key === key)) || { key };
  setHTML($('#gd-crumbs', panel), goraCrumbsHtml(head));
  const title = $('#gd-title', panel);
  if (title.textContent !== (head.summary || head.key)) title.textContent = head.summary || head.key;
  setHTML($('#gd-details', panel), goraDetailsHtml(head));
  const steps = $('#gd-steps', panel);
  if (!d) {
    setHTML(
      $('#gd-desc', panel),
      gora.detailError
        ? `<div class="gd-empty"><b>เปิดการ์ด ${escapeHtml(key)} ไม่สำเร็จ</b><span>${escapeHtml(gora.detailError)}</span><button class="btn btn-sm" ${act('goraOpen', key)}>ลองอีกครั้ง</button></div>`
        : `<div class="gd-empty"><span>${icon('spinner', 18)} กำลังเปิดการ์ด ${escapeHtml(key)}…</span></div>`
    );
    for (const id of ['#gd-room', '#gd-history', '#gd-comments']) setHTML($(id, panel), '');
    steps.hidden = true;
    return;
  }
  const run = d.run;
  const room = goraRoomOf(run);
  setHTML(
    $('#gd-desc', panel),
    `<h3 class="gc-label">รายละเอียด</h3>${goraDocHtml(d.card.descriptionHtml, d.card.description) || '<p class="gd-hint">การ์ดนี้ไม่มีรายละเอียด</p>'}`
  );
  setHTML($('#gd-room', panel), goraRoomHtml(d, run, room));
  // Inputs in the room picker keep what was typed or chosen when the picker is redrawn.
  const folder = $('#gd-folder', panel);
  if (folder && !folder.value && document.activeElement !== folder) folder.value = gora.folders.get(key) ?? d.folder ?? '';
  const pick = $('#gd-room-pick', panel);
  if (pick && gora.roomPick && pick.value !== gora.roomPick && [...pick.options].some((o) => o.value === gora.roomPick)) pick.value = gora.roomPick;

  steps.hidden = false;
  const note = $('#gd-note', panel);
  if (steps.__key !== key) {
    steps.__key = key;
    note.value = gora.notes.get(key) || '';
  }
  const block = goraStepBlock(room, run);
  const off = block || gora.busy ? 'disabled' : '';
  setHTML(
    $('#gd-step-btns', panel),
    GORA_STEPS.map((s) => `<button class="btn btn-sm" ${act('goraStep', key, s.kind)} ${off} title="${escapeHtml(s.hint)}">${escapeHtml(s.label)}</button>`).join('') +
      `<button class="btn btn-sm" ${act('goraStep', key, 'ask')} ${off} title="ส่งข้อความในช่องด้านล่างเป็นคำสั่งของคุณเอง">${icon('send', 14)}สั่งเอง</button>`
  );
  setHTML(
    $('#gd-step-hint', panel),
    escapeHtml(gora.busy ? 'กำลังส่ง…' : block || 'ข้อความในช่องจะส่งไปพร้อมขั้นที่กด หรือพิมพ์คำสั่งของคุณเองแล้วกด "สั่งเอง"')
  );
  setHTML($('#gd-history', panel), goraHistoryHtml(key, run, room));
  setHTML($('#gd-comments', panel), goraCommentsHtml(d));
}

function renderGora() {
  const el = $('#gora');
  if (!el || ui.view !== 'gora') return;
  // Built once, so the search box keeps focus while the rest updates.
  if (!el.__built) {
    el.innerHTML = `
      <div class="gd">
        <div class="ov-top">
          <h2 class="ov-title">การ์ด Gora</h2>
          <div class="auto-tools" id="gd-tools"></div>
        </div>
        <div id="gd-setup"></div>
        <div class="gd-body" id="gd-body" hidden>
          <div class="gb-bar">
            <label class="gd-search">${icon('search', 16)}<span class="sr-only">ค้นหาการ์ด</span>
              <input id="gd-search" type="search" placeholder="ค้นหารหัสหรือชื่อการ์ด" autocomplete="off" spellcheck="false" maxlength="100" />
            </label>
            <select id="gd-sprint" class="pop-select gd-select" data-change-act="goraSetSprint" aria-label="Sprint"></select>
            <select id="gd-project" class="pop-select gd-select" data-change-act="goraSetProject" aria-label="โปรเจกต์"></select>
            <span id="gd-held"></span>
            <span class="gb-note" id="gd-list-note" role="status"></span>
          </div>
          <div class="gb-board" id="gd-cards"></div>
        </div>
      </div>`;
    el.__built = true;
    $('#gd-search', el).value = gora.q;
  }
  if (!gora.status && !gora.statusLoading && !gora.statusError) goraLoadStatus();
  const st = gora.status;
  setHTML($('#gd-tools', el), goraToolsHtml());
  setHTML(
    $('#gd-setup', el),
    st && !st.configured
      ? goraSetupHtml()
      : gora.statusError
        ? `<div class="empty-list">อ่านสถานะ Gora ไม่ได้<br><button class="btn btn-sm" ${act('goraRetryStatus')}>ลองอีกครั้ง</button></div>`
        : !st
          ? '<div class="empty-list">กำลังโหลด…</div>'
          : ''
  );
  const body = $('#gd-body', el);
  body.hidden = !(st && st.configured);
  if (body.hidden) return renderGoraCard();
  // The open card's room moved on (a step answered, a room closed): read its run again.
  if (gora.openKey && gora.detail && !gora.detailLoading && goraSig(gora.openKey) !== gora.detailSig) goraLoadCard(gora.openKey);

  const projects = new Map();
  for (const c of (gora.list && gora.list.cards) || []) {
    if (!c.projectKey) continue;
    const p = projects.get(c.projectKey) || { name: c.projectName || c.projectKey, count: 0 };
    p.count += 1;
    projects.set(c.projectKey, p);
  }
  setHTML(
    $('#gd-project', el),
    `<option value="ALL">ทุกโปรเจกต์</option>${[...projects]
      .map(([k, p]) => `<option value="${escapeHtml(k)}" ${gora.project === k ? 'selected' : ''}>${escapeHtml(`${p.name} (${p.count})`)}</option>`)
      .join('')}`
  );
  setHTML($('#gd-held', el), `<button class="chip" ${act('goraToggleHeld')} aria-pressed="${gora.held}">${icon('terminal', 14)}มีห้องรับผิดชอบ</button>`);
  renderGoraBoard();
  renderGoraCard();
}

/** Room ids in the snapshot go stale between a POST and the next snapshot: use the answer's run now. */
function goraTakeRun(key, run) {
  if (run && gora.detail && gora.detail.card && gora.detail.card.key === key) gora.detail.run = run;
}

function goraStepById(stepId) {
  const run = gora.detail && gora.detail.run;
  return run ? run.steps.find((s) => s.id === stepId) || null : null;
}

function goraPostPreview() {
  const html = renderMarkdown($('#gora-post-body').value);
  $('#gora-post-preview').innerHTML = html || '<p class="gd-hint">ยังไม่มีข้อความ</p>';
}

function goraPostError(message) {
  const el = $('#gora-post-error');
  el.textContent = message || '';
  el.hidden = !message;
}

/** The dialog's confirm button: the only way a comment reaches Gora. */
async function goraConfirmPost() {
  const p = gora.post;
  if (!p || gora.posting) return;
  const text = $('#gora-post-body').value;
  if (!text.trim()) return goraPostError('ข้อความว่างอยู่ ใส่ข้อความก่อนส่ง');
  const ok = $('#gora-post-ok');
  gora.posting = true;
  ok.disabled = true;
  ok.textContent = 'กำลังส่ง…';
  goraPostError('');
  const r = await postJson(`${goraCardUrl(p.key)}/comment`, { stepId: p.stepId, body: text, again: p.again });
  gora.posting = false;
  ok.disabled = false;
  ok.textContent = 'ส่ง comment';
  if (!r.ok) return goraPostError(r.data.error || `ส่งไม่สำเร็จ (${r.status || 'เชื่อมต่อไม่ได้'})`);
  goraTakeRun(p.key, r.data.run);
  gora.post = null;
  if ($('#gora-post-dialog').open) $('#gora-post-dialog').close('done');
  toast(`ส่ง comment บน ${p.key} แล้ว`);
  renderGora();
}

Object.assign(Actions, {
  goraRetryStatus() {
    gora.statusError = false;
    goraLoadStatus();
  },
  goraOpen(key) {
    gora.openKey = key;
    gora.picking = false;
    gora.roomPick = '';
    if (!gora.detail || gora.detail.card.key !== key) gora.detail = null;
    gora.detailError = null;
    renderGora();
    goraLoadCard(key);
  },
  goraBack() {
    const key = gora.openKey;
    if (!key) return;
    gora.openKey = null;
    gora.picking = false;
    renderGora();
    const card = [...document.querySelectorAll('#gd-cards .gb-card')].find((b) => b.getAttribute('data-args') === JSON.stringify([key]));
    if (card) card.focus();
  },
  goraReloadCard() {
    if (gora.openKey) goraLoadCard(gora.openKey, true);
  },
  goraSetSprint(value) {
    gora.sprint = value || null;
    renderGora();
  },
  goraToggleComment(id) {
    if (gora.fullComments.has(id)) gora.fullComments.delete(id);
    else gora.fullComments.add(id);
    renderGora();
  },
  goraRefresh() {
    gora.listError = null;
    goraLoadCards(true);
    if (gora.openKey) goraLoadCard(gora.openKey, true);
  },
  goraSetProject(value) {
    gora.project = value || 'ALL';
    renderGora();
  },
  goraToggleHeld() {
    gora.held = !gora.held;
    renderGora();
  },
  goraPickRoom(value) {
    gora.roomPick = value || '';
  },
  goraPick(on) {
    gora.picking = Boolean(on);
    renderGora();
  },
  goraOpenChat(id) {
    Actions.selectRoom(id);
  },
  /** The card chip in a room's header. */
  goraFromRoom(key) {
    Actions.navigate('gora');
    Actions.goraOpen(key);
  },
  goraToggleAnswer(stepId) {
    if (gora.expanded.has(stepId)) gora.expanded.delete(stepId);
    else gora.expanded.add(stepId);
    renderGora();
  },
  async goraSaveToken() {
    const input = $('#gd-token');
    const token = input ? input.value.trim() : '';
    if (!token) {
      gora.setupError = 'วาง token ก่อน';
      return renderGora();
    }
    gora.busy = true;
    gora.setupError = '';
    renderGora();
    const r = await postJson('/api/gora/config', { token });
    gora.busy = false;
    if (r.ok) {
      gora.status = { configured: r.data.configured, me: r.data.me, webBase: r.data.webBase };
      gora.list = null;
      toast(`เชื่อม Gora แล้ว ในชื่อ ${r.data.me ? r.data.me.name : ''}`);
      goraLoadCards(false);
    } else {
      gora.setupError = r.data.error || `เชื่อมต่อไม่สำเร็จ (${r.status || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'})`;
    }
    renderGora();
  },
  async goraSignOut() {
    const yes = await confirmDialog({
      title: 'ออกจาก Gora?',
      body: 'token ที่บันทึกไว้จะถูกลบ ต้องวาง token ใหม่เพื่อใช้แท็บนี้อีกครั้ง ส่วนขั้นและคำตอบที่ทำไว้ยังอยู่',
      confirmLabel: 'ออกจาก Gora',
      danger: true,
    });
    if (!yes) return;
    const r = await postJson('/api/gora/config', { token: '' });
    if (!r.ok) return toast(r.data.error || 'ออกจาก Gora ไม่สำเร็จ', 'err');
    Object.assign(gora, { status: { configured: false, me: null, webBase: r.data.webBase }, list: null, openKey: null, detail: null });
    toast('ออกจาก Gora แล้ว');
    renderGora();
  },
  async goraBind(key) {
    const pick = $('#gd-room-pick');
    const sessionId = (pick && pick.value) || '';
    if (!sessionId) return toast('เลือกห้องก่อน', 'warn');
    gora.busy = true;
    renderGora();
    const r = await postJson(`${goraCardUrl(key)}/room`, { sessionId });
    gora.busy = false;
    if (r.ok) {
      goraTakeRun(key, r.data.run);
      gora.picking = false;
      gora.roomPick = '';
      const room = appState.sessions.find((s) => s.id === sessionId);
      toast(`ให้ห้อง ${room ? room.room : ''} รับการ์ด ${key} แล้ว`);
    } else {
      toast(r.data.error || `เลือกห้องไม่สำเร็จ (${r.status})`, 'err');
    }
    renderGora();
  },
  async goraOpenRoom(key) {
    const input = $('#gd-folder');
    const cwd = input ? input.value.trim() : '';
    gora.busy = true;
    renderGora();
    const r = await postJson(`${goraCardUrl(key)}/open-room`, { cwd });
    gora.busy = false;
    if (r.ok) {
      goraTakeRun(key, r.data.run);
      gora.picking = false;
      gora.folders.delete(key);
      const launch = r.data.launchResult;
      if (launch && launch.ok === false) toast(`เปิดห้องแล้ว แต่เปิด terminal ไม่สำเร็จ: ${cleanMsg(launch.message)}`, 'warn');
      else toast('เปิดห้องใหม่แล้ว รอ Claude ในแท็บพร้อมแล้วกดขั้นแรกได้เลย');
    } else {
      toast(r.data.error || `เปิดห้องไม่สำเร็จ (${r.status})`, 'err');
    }
    renderGora();
  },
  async goraStep(key, kind) {
    if (gora.busy) return;
    const ta = $('#gd-note');
    const note = ta ? ta.value : '';
    if (kind === 'ask' && !note.trim()) {
      toast('พิมพ์คำสั่งในช่องก่อน แล้วกด "สั่งเอง"', 'warn');
      if (ta) ta.focus();
      return;
    }
    gora.busy = true;
    renderGora();
    const r = await postJson(`${goraCardUrl(key)}/steps`, { kind, note });
    gora.busy = false;
    if (r.ok) {
      goraTakeRun(key, r.data.run);
      gora.notes.delete(key);
      if (ta && gora.openKey === key) ta.value = '';
      toast('ส่งให้ Claude แล้ว คำตอบจะขึ้นที่การ์ดนี้เมื่อจบรอบ');
    } else {
      toast(r.data.error || `ส่งไม่สำเร็จ (${r.status || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'})`, r.status === 423 ? 'warn' : 'err');
      if (r.status === 502) goraLoadCard(key); // an undelivered prompt is recorded as a failed step
    }
    renderGora();
  },
  async goraCancel(key, stepId) {
    const r = await postJson(`${goraCardUrl(key)}/cancel`, { stepId });
    if (r.ok) {
      goraTakeRun(key, r.data.run);
      toast('ยกเลิกขั้นนี้แล้ว สั่งขั้นใหม่ได้เลย');
    } else {
      toast(r.data.error || `ยกเลิกไม่สำเร็จ (${r.status || 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้'})`, 'err');
    }
    renderGora();
  },
  goraOpenPost(key, stepId) {
    const step = goraStepById(stepId);
    if (!step || step.state !== 'answered') return;
    gora.post = { key, stepId, again: Boolean(step.comment) };
    $('#gora-post-title').textContent = step.comment ? `ส่ง comment อีกครั้งบน ${key}` : `ส่งเป็น comment บน ${key}`;
    $('#gora-post-desc').textContent = step.comment
      ? `ขั้นนี้ส่งไปแล้วเมื่อ ${autoTime(step.comment.postedAt, true)} ถ้าส่งอีกจะเป็น comment ใหม่อีกอันบนการ์ด`
      : 'ข้อความนี้จะขึ้นบนการ์ดใน Gora ทันทีที่กดส่ง แก้ไขได้ก่อนส่ง';
    const body = $('#gora-post-body');
    body.value = step.comment ? step.comment.body : step.draft || '';
    goraPostPreview();
    goraPostError('');
    const ok = $('#gora-post-ok');
    ok.disabled = false;
    ok.textContent = 'ส่ง comment';
    $('#gora-post-dialog').showModal();
    body.focus();
    body.setSelectionRange(0, 0);
    body.scrollTop = 0;
  },
});

$('#gora-post-form').addEventListener('submit', (e) => {
  // Only the confirm button posts; ยกเลิก and Esc close the dialog as usual.
  if (e.submitter && e.submitter.value === 'ok') {
    e.preventDefault();
    goraConfirmPost();
  }
});
$('#gora-post-dialog').addEventListener('close', () => {
  if (!gora.posting) gora.post = null;
});

document.addEventListener('input', (e) => {
  const id = e.target.id;
  if (id === 'gd-search') {
    gora.q = e.target.value || '';
    renderGoraBoard();
  } else if (id === 'gd-note' && gora.openKey) {
    gora.notes.set(gora.openKey, e.target.value);
  } else if (id === 'gd-folder' && gora.openKey) {
    gora.folders.set(gora.openKey, e.target.value);
  } else if (id === 'gora-post-body') {
    goraPostPreview();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.target.id === 'gd-token' && e.key === 'Enter') Actions.goraSaveToken();
});

/* ---------- Data ---------- */
function applySnapshot(snap) {
  appState.stages = snap.stages || appState.stages;
  appState.metrics = snap.metrics || appState.metrics;
  appState.usageGuard = snap.usageGuard || appState.usageGuard;
  appState.projects = snap.projects || [];
  appState.categories = snap.categories || [];
  appState.sessions = snap.sessions || [];
  if (snap.hooks) appState.hooks = snap.hooks;
  notifyOnSnapshot();
  if (window.location.hash) setTimeout(openRoomFromHash, 0);
}

/** "#room=<id>" (the guild's "เปิดในหน้าแชท") selects that room once it is in the snapshot. */
function openRoomFromHash() {
  const m = /^#room=(.+)$/.exec(window.location.hash || '');
  if (!m) return;
  let id = '';
  try {
    id = decodeURIComponent(m[1]);
  } catch {
    return;
  }
  if (!appState.sessions.some((x) => x.id === id)) return; // not loaded yet: the next snapshot retries
  history.replaceState(null, '', window.location.pathname + window.location.search);
  Actions.selectRoom(id);
}
window.addEventListener('hashchange', openRoomFromHash);

async function fetchInitialState() {
  try {
    const res = await apiFetch('/api/state');
    const data = await res.json();
    if (data.ok) {
      applySnapshot(data);
      renderAll();
    }
  } catch (err) {
    console.error('Failed to load state:', err);
  }
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderAll();
    if (ide.open) {
      // Keep the open file list in step with new edits without refetching the open file.
      const s = appState.sessions.find((x) => x.id === ide.sessionId);
      if (s && files.signature !== filesSignature(s) && !files.loading) loadFiles(s.id);
    }
  });
}

function connectSSE() {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(AMC_TOKEN)}`);
  es.onopen = () => {
    ui.connected = true;
    renderSidebar();
  };
  es.onmessage = (e) => {
    try {
      const payload = JSON.parse(e.data);
      if (payload.snapshot) {
        if (payload.type === 'init') notifyRebase();
        applySnapshot(payload.snapshot);
        scheduleRender();
      }
    } catch (err) {
      console.error('SSE parse error:', err);
    }
  };
  es.onerror = () => {
    ui.connected = false;
    renderSidebar();
  };
}

// Relative times (including "เช็ค 5m" on the usage card) and the hold countdown drift without
// new events. Only the page re-renders here; nothing is fetched.
setInterval(() => {
  renderList();
  renderHoldBanner();
  renderSidebar();
}, 30000);

renderAll();
fetchInitialState();
connectSSE();
