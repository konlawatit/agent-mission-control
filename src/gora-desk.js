/**
 * Gora desk: work my Gora cards from the dashboard.
 *
 * A card is handed to a room; each step is one prompt typed into that room's terminal, and the
 * room's next Stop answers it. The answer's "## สรุปสำหรับการ์ด" section becomes a draft
 * comment, and only `postComment` (the person's confirmed text) ever writes to Gora.
 *
 * `<dataDir>/gora.json` (mode 0600) holds the token, whose it is and each project's folder; it
 * never leaves the server. `<dataDir>/gora-desk.json` holds one run per card worked from here.
 * A compact copy of a room's run is mirrored onto the room (`session.card`) so every snapshot
 * says which room holds which card.
 */
const fs = require('fs');
const path = require('path');
const { GoraClient, GoraError, DEFAULT_API_BASE, DEFAULT_WEB_BASE } = require('./gora-client');
const { docToText, docToHtml, markdownToDocString } = require('./gora-doc');
const { hasTerminal, answerKey, lastAssistantTextFromTranscript } = require('./quest-runner');

const CONFIG_FILE = 'gora.json';
const RUNS_FILE = 'gora-desk.json';
const SUMMARY_HEADING = '## สรุปสำหรับการ์ด';
const FOOTER = '— สรุปโดย Claude ผ่าน Agent Mission Control';
const CACHE_MS = 60000;
const MAX_RUNS = 300;
const MAX_STEPS = 30;
const MAX_NOTE = 2000;
const MAX_COMMENT = 20000;
// The card's text goes to a file the prompt points at (see buildCardContext): typed into a
// console, a long prompt can outrun the bridge's wait and arrive with its Enter swallowed.
const MAX_DESCRIPTION = 20000;
const MAX_COMMENT_TEXT = 4000;
const CONTEXT_DIR = 'gora-cards';
const PROMPT_COMMENTS = 5;
const SHOWN_COMMENTS = 20; // the latest comments the card shows; the prompt's file keeps PROMPT_COMMENTS
const MAX_DETAILS = 100; // cards whose detail is cached
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}-\d{1,9}$/;
const STEP_STATES = new Set(['running', 'answered', 'failed']);
const CANCELLED_REASON = 'ยกเลิกแล้ว Claude อาจยังทำต่อในห้อง กด "หยุด (Esc)" ในห้องแชทถ้าต้องการหยุด';
const SEPARATOR = ' ‖ ';

const RULES =
  'กติกา: Gora เป็นแบบอ่านอย่างเดียวสำหรับคุณในงานนี้ — อ่านการ์ดด้วยเครื่องมือ Gora ได้ถ้ามี ' +
  'แต่ห้ามคอมเมนต์ ห้ามเปลี่ยนสถานะ และห้ามเริ่ม agent session เพราะผู้ใช้จะตรวจคำตอบแล้วโพสต์ลงการ์ดเอง · ' +
  `จบคำตอบด้วยหัวข้อ "${SUMMARY_HEADING}" แล้วเขียนสรุปใต้หัวข้อนั้นให้วางลงการ์ดเป็น comment ได้ทันที`;

/** One entry per step: its label, and what the prompt asks Claude to do. */
const STEP_KINDS = {
  investigate: {
    label: 'หา root cause',
    task: () =>
      'งานของขั้นนี้: อ่านการ์ดและคอมเมนต์ ไล่หาปัญหาใน repository นี้ แล้วระบุ root cause ' +
      'พร้อมหลักฐาน (ไฟล์:บรรทัด ข้อมูล หรือ log) ห้ามแก้โค้ด',
  },
  plan: {
    label: 'เสนอวิธีแก้',
    task: () =>
      'งานของขั้นนี้: เสนอวิธีแก้ที่เป็นไปได้ แนะนำหนึ่งวิธี ระบุไฟล์ที่ต้องแก้ ความเสี่ยง ' +
      'และวิธีตรวจสอบว่าแก้ได้จริง ห้ามแก้โค้ด',
  },
  fix: {
    label: 'เริ่มแก้ไข',
    task: () =>
      'งานของขั้นนี้: ทำงานบน branch ใหม่ที่แตกจาก branch หลัก (ถ้ายังไม่ได้อยู่บน branch ของการ์ดนี้) ' +
      'แก้ปัญหา รันเทส แล้วรายงานว่าแก้อะไรและตรวจสอบอย่างไร ห้าม push และห้าม merge',
  },
  ask: {
    label: 'สั่งเอง',
    needsNote: true,
    task: (note) => `คำสั่งจากผู้ใช้: ${note}`,
  },
};

class DeskError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// ---------- pure helpers ----------

/** A card key as Gora writes it (upper case); a DeskError 400 when it is not one. */
function parseKey(raw) {
  if (typeof raw !== 'string' || !KEY_RE.test(raw)) throw new DeskError(400, 'รหัสการ์ดไม่ถูกต้อง');
  return raw.toUpperCase();
}

/** Cuts to at most `max` characters, ending with "…" when cut (never half a surrogate pair). */
function clip(text, max) {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** Console input submits on a newline, so text in a prompt is one line; ⏎ marks a line break. */
function oneLine(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]/g, ' ') // tabs, other spaces and line separators
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trim())
    .filter(Boolean)
    .join(' ⏎ ');
}

function cardUrl(webBase, key) {
  return `${String(webBase).replace(/\/+$/, '')}/work-items/${encodeURIComponent(key)}`;
}

/** Where a card's text is written for the room to read: `<dataDir>/gora-cards/<KEY>.md`. */
function cardContextPath(dataDir, key) {
  return path.join(dataDir, CONTEXT_DIR, `${parseKey(key)}.md`);
}

/**
 * The card as a Markdown file for Claude to read: key, summary, type, status, priority, link, the
 * description and the latest comments (newest first), line breaks kept.
 */
function buildCardContext({ card, comments = [], webBase = DEFAULT_WEB_BASE }) {
  const line = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const description = clip(String(card.description || '').replace(/\r\n?/g, '\n').trim(), MAX_DESCRIPTION);
  const latest = comments.slice(0, PROMPT_COMMENTS);
  const commentBlocks = latest.map((c, i) => {
    const day = c.createdAt ? ` · ${String(c.createdAt).slice(0, 10)}` : '';
    const text = clip(String(c.text || '').replace(/\r\n?/g, '\n').trim(), MAX_COMMENT_TEXT) || '(ว่าง)';
    return `### [${i + 1}] ${line(c.authorName) || 'ไม่ทราบชื่อ'}${day}\n\n${text}`;
  });
  return [
    `# ${card.key} · ${line(card.summary)}`,
    [
      `- ประเภท: ${line(card.typeName) || '-'}`,
      `- สถานะ: ${line(card.statusName) || '-'}`,
      `- ความสำคัญ: ${line(card.priorityName) || '-'}`,
      `- ลิงก์: ${cardUrl(webBase, card.key)}`,
    ].join('\n'),
    '## รายละเอียด',
    description || '(ไม่มี)',
    latest.length ? `## คอมเมนต์ล่าสุด ${latest.length} รายการ (ใหม่สุดก่อน)` : '## คอมเมนต์ล่าสุด',
    commentBlocks.length ? commentBlocks.join('\n\n') : '(ยังไม่มี)',
  ].join('\n\n') + '\n';
}

/**
 * The one-line prompt for a step: the card's key, summary, type, status, priority and link, the
 * file holding its description and comments (buildCardContext), then the step's task, the
 * person's note and the rules (Gora is read-only; end with the summary section). It stays short
 * however long the card is.
 */
function buildStepPrompt({ kind, note = '', card, contextFile, webBase = DEFAULT_WEB_BASE }) {
  const spec = STEP_KINDS[kind];
  const meta = [
    `การ์ด: ${card.key} "${oneLine(card.summary)}"`,
    `ประเภท: ${oneLine(card.typeName) || '-'}`,
    `สถานะ: ${oneLine(card.statusName) || '-'}`,
    `ความสำคัญ: ${oneLine(card.priorityName) || '-'}`,
    `ลิงก์: ${cardUrl(webBase, card.key)}`,
  ].join(' · ');
  const cleanNote = oneLine(note);
  const parts = [
    `🎫 การ์ด Gora ${card.key} · ขั้น: ${spec.label}`,
    meta,
    `รายละเอียดการ์ดและคอมเมนต์ล่าสุดอยู่ในไฟล์ ${contextFile} อ่านไฟล์นี้ก่อนเริ่ม`,
    oneLine(spec.task(cleanNote)),
  ];
  if (cleanNote && !spec.needsNote) parts.push(`ข้อความเพิ่มเติมจากผู้ใช้: ${cleanNote}`);
  parts.push(RULES);
  return parts.join(SEPARATOR);
}

// A line holding only the heading's words, with any heading or bold markers around them.
const HEADING_RE = /^[ \t]*(?:[#*_]+[ \t]*)*สรุปสำหรับการ์ด[ \t]*(?:[*_:]+[ \t]*)*$/gm;

/**
 * The part of an answer meant for the card: what follows the last "## สรุปสำหรับการ์ด" heading,
 * else the whole answer; with the footer line. '' for an empty answer.
 */
function buildDraft(answer) {
  const text = String(answer || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  let last = null;
  for (const m of text.matchAll(HEADING_RE)) last = m;
  const section = last ? text.slice(last.index + last[0].length).trim() : '';
  return `${section || text}\n\n${FOOTER}`;
}

/** The fields of a Gora card the dashboard shows. */
function cardFields(item, webBase) {
  const str = (v) => (typeof v === 'string' ? v : v == null ? null : String(v));
  return {
    key: String(item.key || '').toUpperCase(),
    projectKey: str(item.projectKey),
    projectName: str(item.projectName),
    summary: str(item.summary) || '',
    typeKey: str(item.typeKey),
    typeName: str(item.typeName),
    statusKey: str(item.statusKey),
    statusName: str(item.statusName),
    statusCategoryKey: str(item.statusCategoryKey),
    priorityKey: str(item.priorityKey),
    priorityName: str(item.priorityName),
    assigneeName: str(item.assigneeName),
    sprintName: str(item.sprintName),
    parentKey: str(item.parentKey),
    parentSummary: str(item.parentSummary),
    createdAt: str(item.createdAt),
    updatedAt: str(item.updatedAt),
    url: cardUrl(webBase, String(item.key || '').toUpperCase()),
  };
}

/**
 * The board Gora opens for a project (the first by position): its columns in order, each with the
 * status keys it holds, and the names of its running sprints. Null when the project has none.
 */
function boardFields(list) {
  const byPosition = (a, b) => (Number(a.position) || 0) - (Number(b.position) || 0);
  const board = (Array.isArray(list) ? list : []).filter((b) => b && Array.isArray(b.columns)).sort(byPosition)[0];
  if (!board) return null;
  const columns = board.columns
    .filter((c) => c && typeof c.name === 'string' && c.name.trim())
    .sort(byPosition)
    .map((c) => ({ name: c.name.trim(), statusKeys: (Array.isArray(c.statusKeys) ? c.statusKeys : []).map(String) }));
  if (!columns.length) return null;
  const sprints = (Array.isArray(board.runningSprints) ? board.runningSprints : [])
    .map((s) => s && s.name)
    .filter((name) => typeof name === 'string' && name);
  return { name: typeof board.name === 'string' ? board.name : '', columns, sprints };
}

function mirrorOf(run) {
  const step = run.steps[run.steps.length - 1] || null;
  return {
    key: run.key,
    summary: run.summary,
    stepKind: step ? step.kind : null,
    stepLabel: step ? STEP_KINDS[step.kind].label : null,
    state: step ? step.state : null,
  };
}

function defaultDirectory(dir) {
  if (!dir || typeof dir !== 'string') return null;
  try {
    const resolved = path.resolve(dir);
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

/** Writes `data` as JSON: a temp file, then a rename, so a crash never leaves half a file. */
function writeJsonAtomic(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, mode ? 2 : 0), { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  if (mode) {
    try {
      fs.chmodSync(file, mode);
    } catch {}
  }
}

class GoraDesk {
  constructor(store, bridge, options = {}) {
    this.store = store;
    this.bridge = bridge;
    this.usageGuard = options.usageGuard || null;
    this.dataDir = options.dataDir || store.dataDir;
    this.configFile = path.join(this.dataDir, CONFIG_FILE);
    this.runsFile = path.join(this.dataDir, RUNS_FILE);
    this.now = options.now || (() => Date.now());
    this.fetch = options.fetch;
    this.timeoutMs = options.timeoutMs;
    this.cacheMs = options.cacheMs ?? CACHE_MS;
    this.saveDebounceMs = options.saveDebounceMs ?? 300;
    this.resolveDirectory = options.resolveDirectory || defaultDirectory;
    this.readTranscriptText = options.readTranscriptText || lastAssistantTextFromTranscript;
    // Makes a room in a folder and opens its terminal: async ({ cwd, room, goal }) => { sessionId, launchResult }.
    this.openRoomInFolder = options.openRoom || null;

    this.config = this._loadConfig(options);
    this.runs = new Map(); // card key -> Run
    this._cards = null; // { at, cards } — my open cards, as Gora last listed them
    this._details = new Map(); // card key -> { at, card, comments }
    this._baseline = new Map(); // step id -> the room's last answer before the step was sent
    this._posting = new Set(); // step ids whose comment is on its way
    this._saveTimer = null;
    this._dirty = false;
    this._stopped = false;

    this._onChange = (evt) => {
      try {
        this._handleChange(evt);
      } catch {
        // One bad event must not take the server down.
      }
    };
    this._load();
    store.on('change', this._onChange);
  }

  // ---------- config ----------

  _loadConfig(options) {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) || {};
    } catch {}
    const text = (v) => (typeof v === 'string' && v ? v : null);
    const folders = {};
    if (raw.folders && typeof raw.folders === 'object') {
      for (const [k, v] of Object.entries(raw.folders)) if (typeof v === 'string' && v) folders[k] = v;
    }
    return {
      apiBase: options.apiBase || text(raw.apiBase) || DEFAULT_API_BASE,
      webBase: options.webBase || text(raw.webBase) || DEFAULT_WEB_BASE,
      token: text(raw.token) || '',
      me: raw.me && text(raw.me.id) ? { id: raw.me.id, name: String(raw.me.name || raw.me.id) } : null,
      folders,
    };
  }

  _saveConfig() {
    try {
      writeJsonAtomic(this.configFile, this.config, 0o600);
    } catch {}
  }

  _configured() {
    return Boolean(this.config.token && this.config.me);
  }

  _client(token = this.config.token) {
    return new GoraClient({ apiBase: this.config.apiBase, token, fetch: this.fetch, timeoutMs: this.timeoutMs });
  }

  _requireClient() {
    if (!this._configured()) throw new DeskError(409, 'ยังไม่ได้เชื่อม Gora ใส่ token ในแท็บการ์ด Gora ก่อน');
    return this._client();
  }

  /** What the browser may know: whether a token is set and whose it is. Never the token. */
  status() {
    const configured = this._configured();
    return { configured, me: configured ? { ...this.config.me } : null, webBase: this.config.webBase };
  }

  /** Checks a token with Gora (`GET /api/me`) and saves it; '' signs out. */
  async configure(token) {
    if (typeof token !== 'string') throw new DeskError(400, 'token ต้องเป็นข้อความ');
    const value = token.trim();
    if (!value) {
      this.config.token = '';
      this.config.me = null;
      this._forget();
      this._saveConfig();
      return this.status();
    }
    if (value.length > 4096 || /\s/.test(value)) throw new DeskError(400, 'token ไม่ถูกต้อง');
    let me;
    try {
      me = await this._client(value).me();
    } catch (err) {
      if (err instanceof GoraError && (err.status === 401 || err.status === 403)) {
        throw new DeskError(400, 'Gora ไม่รับ token นี้ สร้าง token ใหม่ในหน้า Gora แล้วลองอีกครั้ง');
      }
      throw err;
    }
    if (!me || me.userId === null || me.userId === undefined || me.userId === '') {
      throw new DeskError(400, 'Gora ไม่รับ token นี้ (ไม่พบผู้ใช้ของ token) สร้าง token ใหม่ในหน้า Gora แล้วลองอีกครั้ง');
    }
    this.config.token = value;
    this.config.me = { id: String(me.userId), name: String(me.displayName || me.email || me.userId) };
    this._forget();
    this._saveConfig();
    return this.status();
  }

  _forget() {
    this._cards = null;
    this._details.clear();
  }

  // ---------- cards ----------

  /**
   * `{ cards, boards, fetchedAt }`: my open cards and the ones I finished in a running sprint, in
   * board order, each with its run summary; and the board of each project they come from, so the
   * page can lay them out in the columns Gora shows. Cached for a minute.
   */
  async listCards({ refresh = false } = {}) {
    const client = this._requireClient();
    if (refresh || !this._cards || this.now() - this._cards.at >= this.cacheMs) {
      // The Done column and the boards only shape the page: without them the open cards still show.
      const [open, done] = await Promise.all([client.listAssigned(), client.listDoneInRunningSprints().catch(() => [])]);
      const seen = new Set();
      const cards = [...open, ...done]
        .map((item) => cardFields(item, this.config.webBase))
        .filter((card) => card.key && !seen.has(card.key) && seen.add(card.key));
      const boards = {};
      const projects = [...new Set(cards.map((card) => card.projectKey).filter(Boolean))];
      await Promise.all(
        projects.map(async (project) => {
          const board = boardFields(await client.listBoards(project).catch(() => []));
          if (board) boards[project] = board;
        })
      );
      this._cards = { at: this.now(), cards, boards };
    }
    return {
      cards: this._cards.cards.map((card) => ({ ...card, run: this._runSummary(card.key) })),
      boards: this._cards.boards,
      fetchedAt: new Date(this._cards.at).toISOString(),
    };
  }

  /** `{ card, comments, run, folder }`: one card with its description and latest comments as text. */
  async getCard(rawKey, { refresh = false } = {}) {
    const key = parseKey(rawKey);
    const client = this._requireClient();
    const detail = await this._detail(client, key, refresh);
    return {
      card: { ...detail.card },
      comments: detail.comments.map((c) => ({ ...c })),
      run: this._runCopy(key),
      folder: this.config.folders[detail.card.projectKey] || null,
    };
  }

  async _detail(client, key, refresh) {
    const cached = this._details.get(key);
    if (!refresh && cached && this.now() - cached.at < this.cacheMs) return cached;
    const [item, comments] = await Promise.all([client.getItem(key), client.listComments(key, SHOWN_COMMENTS)]);
    // `text` feeds the prompt's card file; `html` (null for a plain-text body) is what the page draws.
    const entry = {
      at: this.now(),
      card: {
        ...cardFields({ ...item, key: (item && item.key) || key }, this.config.webBase),
        description: docToText(item && item.description),
        descriptionHtml: docToHtml(item && item.description),
        commentCount: Number.isFinite(Number(item && item.commentCount)) ? Number(item.commentCount) : null,
      },
      comments: comments.map((c) => ({
        id: c.id == null ? null : String(c.id),
        authorName: typeof c.authorName === 'string' ? c.authorName : null,
        authorIsServiceAccount: Boolean(c.authorIsServiceAccount),
        createdAt: typeof c.createdAt === 'string' ? c.createdAt : null,
        text: docToText(c.body),
        html: docToHtml(c.body),
      })),
    };
    this._details.delete(key);
    this._details.set(key, entry);
    while (this._details.size > MAX_DETAILS) this._details.delete(this._details.keys().next().value);
    return entry;
  }

  // ---------- rooms ----------

  /** Hands the card to a live room; remembers the room's folder for the card's project. */
  async bindRoom(rawKey, sessionId) {
    const key = parseKey(rawKey);
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw new DeskError(400, 'ไม่ได้เลือกห้อง');
    const client = this._requireClient();
    const session = this.store.sessions.get(sessionId);
    if (!session) throw new DeskError(404, 'ไม่พบห้องนี้');
    if (session.lifecycle === 'history') throw new DeskError(409, 'ห้องนี้ปิดไปแล้ว กู้คืนห้องก่อนแล้วค่อยเลือก');
    this._checkRebind(key, sessionId);
    const detail = await this._detail(client, key, false);
    this._bind(key, detail.card, sessionId);
    return this._runCopy(key);
  }

  /**
   * Opens a terminal room in `cwd` (or the folder last used for the card's project) and hands
   * it the card. Answers `{ run, sessionId, launchResult }`.
   */
  async openRoom(rawKey, cwd) {
    const key = parseKey(rawKey);
    if (cwd !== undefined && cwd !== null && typeof cwd !== 'string') throw new DeskError(400, 'โฟลเดอร์ต้องเป็นข้อความ');
    const client = this._requireClient();
    if (!this.openRoomInFolder) throw new DeskError(501, 'เปิดห้องใหม่จากที่นี่ไม่ได้');
    this._checkRebind(key, null);
    const detail = await this._detail(client, key, false);
    const wanted = cwd && cwd.trim() ? cwd.trim() : this.config.folders[detail.card.projectKey];
    const folder = this.resolveDirectory(wanted);
    if (!folder) {
      throw new DeskError(400, wanted ? `ไม่พบโฟลเดอร์: ${String(wanted).slice(0, 300)}` : 'ใส่โฟลเดอร์ของโปรเจกต์ก่อน');
    }
    const summary = detail.card.summary ? ` ${clip(oneLine(detail.card.summary), 40)}` : '';
    const opened = await this.openRoomInFolder({ cwd: folder, room: `${key}${summary}`, goal: `การ์ด Gora ${key}` });
    this._bind(key, detail.card, opened.sessionId, folder);
    return { run: this._runCopy(key), sessionId: opened.sessionId, launchResult: opened.launchResult || null };
  }

  /** A card may change rooms only between steps, and only to a room no other step is using. */
  _checkRebind(key, sessionId) {
    const run = this.runs.get(key);
    if (run && this._runningStep(run) && run.sessionId !== sessionId) {
      throw new DeskError(409, 'การ์ดนี้มีขั้นที่กำลังทำอยู่ รอให้จบก่อนเปลี่ยนห้อง');
    }
    if (!sessionId) return;
    for (const other of this.runs.values()) {
      if (other.key !== key && other.sessionId === sessionId && this._runningStep(other)) {
        throw new DeskError(409, `ห้องนี้กำลังทำการ์ด ${other.key} อยู่ รอให้จบก่อน`);
      }
    }
  }

  /** The room holds one card: whichever card it held before lets it go. */
  _bind(key, card, sessionId, folder = null) {
    const run = this._ensureRun(key, card);
    const previous = run.sessionId;
    for (const other of this.runs.values()) {
      if (other !== run && other.sessionId === sessionId) {
        other.sessionId = null;
        this._touch(other);
      }
    }
    run.sessionId = sessionId;
    this._touch(run, previous);
    const session = this.store.sessions.get(sessionId);
    const dir = folder || (session && session.cwd);
    if (dir && card.projectKey && this.config.folders[card.projectKey] !== dir) {
      this.config.folders[card.projectKey] = dir;
      this._saveConfig();
    }
  }

  _ensureRun(key, card) {
    let run = this.runs.get(key);
    const nowIso = new Date(this.now()).toISOString();
    if (!run) {
      run = { key, summary: '', projectKey: null, sessionId: null, steps: [], createdAt: nowIso, updatedAt: nowIso };
      this.runs.set(key, run);
      this._prune();
    }
    if (card.summary) run.summary = card.summary;
    if (card.projectKey) run.projectKey = card.projectKey;
    return run;
  }

  // ---------- steps ----------

  /** Sends one step to the card's room. Refusals are DeskErrors (400, 409, 423) or GoraErrors. */
  async startStep(rawKey, body = {}) {
    const key = parseKey(rawKey);
    const spec = Object.prototype.hasOwnProperty.call(STEP_KINDS, body.kind) ? STEP_KINDS[body.kind] : null;
    if (!spec) throw new DeskError(400, 'ไม่รู้จักขั้นนี้');
    if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') throw new DeskError(400, 'ข้อความต้องเป็นข้อความ');
    const note = String(body.note || '').trim();
    if (note.length > MAX_NOTE) throw new DeskError(400, `ข้อความยาวเกิน ${MAX_NOTE.toLocaleString('en-US')} ตัวอักษร`);
    if (spec.needsNote && !note) throw new DeskError(400, 'พิมพ์คำสั่งที่จะให้ Claude ทำก่อน');
    const client = this._requireClient();
    const { run, session } = this._checkStepAllowed(key);

    // Fresh card text for the prompt; then look again, a second press may have won meanwhile.
    const detail = await this._detail(client, key, true);
    this._checkStepAllowed(key);

    const nowMs = this.now();
    const step = {
      id: `step-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`,
      kind: body.kind,
      note,
      state: 'running',
      sentAt: new Date(nowMs).toISOString(),
      answeredAt: null,
      answer: null,
      draft: null,
      error: null,
      comment: null,
    };
    const contextFile = cardContextPath(this.dataDir, key);
    fs.mkdirSync(path.dirname(contextFile), { recursive: true });
    fs.writeFileSync(contextFile, buildCardContext({ card: detail.card, comments: detail.comments, webBase: this.config.webBase }));
    const prompt = buildStepPrompt({ kind: step.kind, note, card: detail.card, contextFile, webBase: this.config.webBase });
    if (detail.card.summary) run.summary = detail.card.summary;
    run.steps.push(step);
    this._trimSteps(run);
    this._baseline.set(step.id, answerKey(this.readTranscriptText(session)));
    this._touch(run); // recorded first: a very fast Stop may arrive before the bridge answers

    let result;
    try {
      result = await this.bridge.dispatchCommand(session.id, prompt, { noQueue: true });
    } catch (err) {
      result = { ok: false, delivered: false, message: err && err.message };
    }
    if (!result || result.ok === false || result.delivered === false) {
      const reason = `ส่งคำสั่งไม่ถึง Claude: ${(result && result.message) || 'ไม่ทราบสาเหตุ'}`;
      if (step.state === 'running') this._fail(run, step, reason);
      throw new DeskError(502, reason);
    }
    return this._runCopy(key);
  }

  _checkStepAllowed(key) {
    const run = this.runs.get(key);
    if (!run || !run.sessionId) throw new DeskError(409, 'ยังไม่มีห้องรับผิดชอบการ์ดนี้ เลือกห้องหรือเปิดห้องใหม่ก่อน');
    const session = this.store.sessions.get(run.sessionId);
    if (!session || session.lifecycle === 'history') {
      throw new DeskError(409, 'ห้องของการ์ดนี้ปิดไปแล้ว กู้คืนห้องหรือเลือกห้องอื่น');
    }
    if (!hasTerminal(session)) {
      throw new DeskError(409, 'ห้องนี้ยังไม่มี terminal ให้ส่งคำสั่ง รอให้ Claude ในแท็บพร้อม หรือเปิดห้องต่อใน terminal ก่อน');
    }
    if (this._runningStep(run)) throw new DeskError(409, 'การ์ดนี้มีขั้นที่กำลังทำอยู่แล้ว รอให้จบก่อน');
    if (session.status === 'working' || session.status === 'needs_input' || this._runningIn(session.id)) {
      throw new DeskError(409, 'ห้องนี้กำลังทำงานหรือรอคำตอบอยู่ รอให้ว่างก่อน');
    }
    if (this.usageGuard && this.usageGuard.isHolding()) {
      throw new DeskError(423, 'พักงานรอ usage reset อยู่ ยังส่งขั้นใหม่ไม่ได้');
    }
    return { run, session };
  }

  // ---------- comments ----------

  /** Posts the confirmed Markdown as a comment on the card. The only write this desk makes to Gora. */
  /**
   * Gives up on a running step whose Stop never came (a prompt left unsent in the terminal, a lost
   * hook), so the card can take another step. Claude is not interrupted; Esc in the room does that.
   */
  cancelStep(rawKey, stepId) {
    const key = parseKey(rawKey);
    const run = this.runs.get(key);
    const step = run && typeof stepId === 'string' ? run.steps.find((s) => s.id === stepId) : null;
    if (!step) throw new DeskError(404, 'ไม่พบขั้นนี้ในการ์ด');
    if (step.state !== 'running') throw new DeskError(409, 'ขั้นนี้ไม่ได้กำลังทำอยู่');
    this._fail(run, step, CANCELLED_REASON);
    return this._runCopy(key);
  }

  async postComment(rawKey, body = {}) {
    const key = parseKey(rawKey);
    if (typeof body.stepId !== 'string' || !body.stepId) throw new DeskError(400, 'ไม่ได้ระบุขั้นที่จะส่ง');
    if (typeof body.body !== 'string' || !body.body.trim()) throw new DeskError(400, 'ข้อความ comment ว่างอยู่');
    const text = body.body.trim();
    if (text.length > MAX_COMMENT) throw new DeskError(400, `comment ยาวเกิน ${MAX_COMMENT.toLocaleString('en-US')} ตัวอักษร`);
    const client = this._requireClient();
    const run = this.runs.get(key);
    const step = run && run.steps.find((s) => s.id === body.stepId);
    if (!step) throw new DeskError(404, 'ไม่พบขั้นนี้ในการ์ด');
    if (step.state !== 'answered') throw new DeskError(409, 'ส่งได้เฉพาะขั้นที่ Claude ตอบแล้ว');
    if (step.comment && body.again !== true) {
      throw new DeskError(409, 'ขั้นนี้ส่ง comment ไปแล้ว กด "ส่งอีกครั้ง" ถ้าต้องการส่งซ้ำ');
    }
    if (this._posting.has(step.id)) throw new DeskError(409, 'กำลังส่ง comment ของขั้นนี้อยู่');
    this._posting.add(step.id);
    try {
      const posted = await client.addComment(key, markdownToDocString(text));
      step.comment = {
        body: text,
        postedAt: new Date(this.now()).toISOString(),
        commentId: posted && posted.id != null ? String(posted.id) : null,
      };
      this._details.delete(key); // its latest comments changed
      this._touch(run);
      return { comment: { ...step.comment }, run: this._runCopy(key) };
    } finally {
      this._posting.delete(step.id);
    }
  }

  // ---------- events ----------

  _handleChange({ type, detail } = {}) {
    if (this._stopped) return;
    const sessionId = detail && detail.sessionId;
    if (!sessionId) return;
    if (type === 'hook_event') {
      if (detail.hookEvent === 'Stop') this._onStop(sessionId, detail);
      else if (detail.hookEvent === 'SessionEnd') this._failRoom(sessionId, 'ปิด terminal ไปแล้ว ก่อนที่ Claude จะตอบ');
    } else if (type === 'session_archived') {
      this._failRoom(sessionId, 'ห้องถูกเก็บเข้าประวัติก่อนที่ Claude จะตอบ');
    } else if (type === 'session_removed') {
      this._failRoom(sessionId, 'ห้องถูกลบก่อนที่ Claude จะตอบ');
      for (const run of this.runs.values()) {
        if (run.sessionId === sessionId) {
          run.sessionId = null;
          this._touch(run);
        }
      }
    } else if (type === 'session_merged' && detail.into) {
      // The room was merged into another (same Claude session or terminal): its cards follow.
      for (const run of this.runs.values()) {
        if (run.sessionId === sessionId) {
          run.sessionId = detail.into;
          this._touch(run);
        }
      }
    }
  }

  _onStop(sessionId, detail) {
    const found = this._runningIn(sessionId);
    if (!found) return;
    const { run, step } = found;
    let answer = typeof detail.lastAssistantMessage === 'string' ? detail.lastAssistantMessage.trim() : '';
    if (!answer) {
      // The hook carried no text: the transcript, unless it still ends with the answer before this step.
      const fromFile = String(this.readTranscriptText(this.store.sessions.get(sessionId)) || '').trim();
      if (fromFile && answerKey(fromFile) !== this._baseline.get(step.id)) answer = fromFile;
    }
    this._baseline.delete(step.id);
    if (!answer) {
      this._fail(run, step, 'Claude จบรอบโดยไม่มีข้อความตอบ ดูรายละเอียดในห้องแชท');
      return;
    }
    step.state = 'answered';
    step.answeredAt = new Date(this.now()).toISOString();
    step.answer = answer;
    step.draft = buildDraft(answer);
    this._touch(run);
  }

  _failRoom(sessionId, reason) {
    const found = this._runningIn(sessionId);
    if (found) this._fail(found.run, found.step, reason);
  }

  _fail(run, step, reason) {
    step.state = 'failed';
    step.error = reason;
    this._baseline.delete(step.id);
    this._touch(run);
  }

  // ---------- helpers ----------

  _runningStep(run) {
    return run.steps.find((s) => s.state === 'running') || null;
  }

  _runningIn(sessionId) {
    for (const run of this.runs.values()) {
      if (run.sessionId !== sessionId) continue;
      const step = this._runningStep(run);
      if (step) return { run, step };
    }
    return null;
  }

  /** The run a room shows: the one with a running step, else the one touched last. */
  _runForRoom(sessionId) {
    const found = this._runningIn(sessionId);
    if (found) return found.run;
    let best = null;
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId && (!best || Date.parse(run.updatedAt) >= Date.parse(best.updatedAt))) best = run;
    }
    return best;
  }

  _runSummary(key) {
    const run = this.runs.get(key);
    if (!run) return null;
    const { stepKind, stepLabel, state } = mirrorOf(run);
    return { sessionId: run.sessionId, stepKind, stepLabel, state, updatedAt: run.updatedAt };
  }

  _runCopy(key) {
    const run = this.runs.get(key);
    return run ? structuredClone(run) : null;
  }

  _trimSteps(run) {
    while (run.steps.length > MAX_STEPS) {
      const i = run.steps.findIndex((s) => s.state !== 'running');
      if (i === -1) break;
      run.steps.splice(i, 1);
    }
  }

  /** Keeps the newest MAX_RUNS runs, dropping ones with no room and no running step first. */
  _prune() {
    if (this.runs.size <= MAX_RUNS) return;
    const sorted = Array.from(this.runs.values()).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    let excess = this.runs.size - MAX_RUNS;
    for (const run of sorted) {
      if (excess <= 0) break;
      if (run.sessionId || this._runningStep(run)) continue;
      this.runs.delete(run.key);
      excess -= 1;
    }
  }

  /** Records a change: timestamp, the rooms' mirrors (this one and any it left), a save soon. */
  _touch(run, ...formerRooms) {
    run.updatedAt = new Date(this.now()).toISOString();
    for (const id of new Set([run.sessionId, ...formerRooms])) this._mirrorRoom(id);
    this._scheduleSave();
  }

  _mirrorRoom(sessionId) {
    if (!sessionId) return;
    const session = this.store.sessions.get(sessionId);
    if (!session) return;
    const run = this._runForRoom(sessionId);
    const card = run ? mirrorOf(run) : null;
    if (JSON.stringify(session.card || null) === JSON.stringify(card)) return;
    this.store.updateSession(sessionId, { card });
  }

  // ---------- persistence ----------

  flush() {
    if (this._dirty) this._save();
  }

  stop() {
    this._stopped = true;
    this.store.removeListener('change', this._onChange);
    this.flush();
  }

  _scheduleSave() {
    this._dirty = true;
    if (this._saveTimer || this._stopped) return;
    this._saveTimer = setTimeout(() => this._save(), this.saveDebounceMs);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  _save() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    try {
      writeJsonAtomic(this.runsFile, { version: 1, runs: Array.from(this.runs.values()) });
    } catch {}
  }

  _cleanStep(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
    if (!Object.prototype.hasOwnProperty.call(STEP_KINDS, raw.kind) || !STEP_STATES.has(raw.state)) return null;
    const text = (v) => (typeof v === 'string' ? v : null);
    const time = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
    const comment =
      raw.comment && typeof raw.comment.body === 'string'
        ? { body: raw.comment.body, postedAt: time(raw.comment.postedAt), commentId: text(raw.comment.commentId) }
        : null;
    return {
      id: raw.id,
      kind: raw.kind,
      note: text(raw.note) || '',
      state: raw.state,
      sentAt: time(raw.sentAt),
      answeredAt: time(raw.answeredAt),
      answer: text(raw.answer),
      draft: text(raw.draft),
      error: text(raw.error),
      comment,
    };
  }

  /**
   * Loads gora-desk.json. A running step whose room is gone fails; one whose room is still here
   * keeps waiting for its Stop. Every room's mirror is re-applied, and a mirror left on a room no
   * run points at is cleared.
   */
  _load() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.runsFile, 'utf8'));
    } catch {}
    const list = raw && Array.isArray(raw.runs) ? raw.runs : [];
    for (const item of list) {
      if (!item || typeof item.key !== 'string' || !KEY_RE.test(item.key)) continue;
      const created = Number.isNaN(Date.parse(item.createdAt)) ? new Date(this.now()).toISOString() : item.createdAt;
      const run = {
        key: item.key.toUpperCase(),
        summary: typeof item.summary === 'string' ? item.summary : '',
        projectKey: typeof item.projectKey === 'string' ? item.projectKey : null,
        sessionId: typeof item.sessionId === 'string' && item.sessionId ? item.sessionId : null,
        steps: (Array.isArray(item.steps) ? item.steps : []).map((s) => this._cleanStep(s)).filter(Boolean).slice(-MAX_STEPS),
        createdAt: created,
        updatedAt: Number.isNaN(Date.parse(item.updatedAt)) ? created : item.updatedAt,
      };
      this.runs.set(run.key, run);
    }
    for (const run of this.runs.values()) {
      const step = this._runningStep(run);
      if (step && !this.store.sessions.has(run.sessionId)) {
        step.state = 'failed';
        step.error = 'ห้องของการ์ดนี้ไม่อยู่แล้ว';
        this._dirty = true;
      }
    }
    const held = new Set();
    for (const run of this.runs.values()) if (run.sessionId) held.add(run.sessionId);
    for (const id of held) this._mirrorRoom(id);
    for (const [id, session] of this.store.sessions) {
      if (session.card && !held.has(id)) this.store.updateSession(id, { card: null });
    }
    if (this._dirty) this._scheduleSave();
  }
}

module.exports = {
  GoraDesk,
  DeskError,
  STEP_KINDS,
  SUMMARY_HEADING,
  FOOTER,
  CONFIG_FILE,
  RUNS_FILE,
  buildStepPrompt,
  buildCardContext,
  cardContextPath,
  buildDraft,
  parseKey,
};
