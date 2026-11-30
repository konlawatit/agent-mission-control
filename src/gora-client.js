/**
 * Gora's REST API, read with a personal access token: who the token belongs to, my cards, a
 * project's boards, one card, its latest comments, and posting a comment. Every failure is a GoraError carrying
 * Gora's HTTP status (0 when Gora never answered) and the message Gora gave.
 */

const DEFAULT_API_BASE = 'https://gora-api.go5.li';
const DEFAULT_WEB_BASE = 'https://gora.go5.li';
const TIMEOUT_MS = 15000;
const PAGE_SIZE = 100;
const MAX_CARDS = 300;

class GoraError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The message in an error answer: ProblemDetails, `{ error }`, `{ message }`, or the text. */
function errorMessage(status, raw) {
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {}
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const fromJson = data && typeof data === 'object' ? pick(data.error) || pick(data.message) || pick(data.detail) || pick(data.title) : '';
  const text = fromJson || pick(raw).slice(0, 300);
  return text || `HTTP ${status}`;
}

class GoraClient {
  constructor({ apiBase = DEFAULT_API_BASE, token = '', timeoutMs = TIMEOUT_MS, fetch: fetchImpl = globalThis.fetch } = {}) {
    this.apiBase = String(apiBase).replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  async _request(method, urlPath, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    let raw;
    try {
      res = await this.fetch(this.apiBase + urlPath, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      raw = await res.text();
    } catch (err) {
      if (controller.signal.aborted) {
        throw new GoraError(0, `Gora ไม่ตอบภายใน ${Math.round(this.timeoutMs / 1000)} วินาที`);
      }
      throw new GoraError(0, `ติดต่อ Gora ไม่ได้: ${(err && err.message) || err}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new GoraError(res.status, errorMessage(res.status, raw));
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch {
      throw new GoraError(res.status, 'Gora ตอบกลับมาในรูปแบบที่อ่านไม่ได้');
    }
  }

  /** `{ userId, displayName, ... }`; `userId` is null when the token is missing or not valid. */
  me() {
    return this._request('GET', '/api/me');
  }

  /** Work items for a query, in board order (rank), every page up to `max`. */
  async _listItems(query, max) {
    const items = [];
    for (let skip = 0; skip < max; skip += PAGE_SIZE) {
      const page = await this._request('GET', `/api/work-items?${query}&orderBy=rank&take=${PAGE_SIZE}&skip=${skip}`);
      if (!page || !Array.isArray(page.items)) throw new GoraError(200, 'Gora ส่งรายการการ์ดมาในรูปแบบที่อ่านไม่ได้');
      items.push(...page.items);
      const total = Number(page.total);
      if (!page.items.length || items.length >= (Number.isFinite(total) ? total : items.length)) break;
    }
    return items.slice(0, max);
  }

  /** My open cards (at most 300). */
  listAssigned() {
    return this._listItems('assigneeIds=@me&complete=false', MAX_CARDS);
  }

  /** My finished cards in the sprints running now: the board's Done column. */
  listDoneInRunningSprints() {
    return this._listItems(`assigneeIds=@me&complete=true&sprintKey=${encodeURIComponent('(active)')}`, PAGE_SIZE);
  }

  /** A project's boards, each with its columns (name and status keys) and running sprints. */
  async listBoards(projectKey) {
    const list = await this._request('GET', `/api/boards?projectKey=${encodeURIComponent(projectKey)}`);
    return Array.isArray(list) ? list : [];
  }

  getItem(key) {
    return this._request('GET', `/api/work-items/${encodeURIComponent(key)}`);
  }

  /** The newest `take` comments, newest first. */
  async listComments(key, take = 5) {
    const list = await this._request('GET', `/api/work-items/${encodeURIComponent(key)}/comments?order=newest&take=${take}`);
    return Array.isArray(list) ? list : [];
  }

  /** Posts `body` (a ProseMirror doc as a JSON string). Answers the new comment. */
  addComment(key, body) {
    return this._request('POST', `/api/work-items/${encodeURIComponent(key)}/comments`, { body });
  }
}

module.exports = { GoraClient, GoraError, DEFAULT_API_BASE, DEFAULT_WEB_BASE, MAX_CARDS };
