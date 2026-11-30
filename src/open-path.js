'use strict';

/**
 * Turning a path someone clicked in the dashboard into a `vscode://file/...` link.
 *
 * The paths that reach here come from chat text, which is model output and can be steered by
 * whatever Claude happened to read. So this module never runs anything: it resolves the path,
 * canonicalises it, checks it is a real file on this machine, and hands back a URI string. The
 * browser gives that URI to the OS protocol handler, which opens it in VS Code's editor. No
 * shell, no `start`, no default-app verb, so an `.exe` or a `.bat` is shown, never run — which
 * is also why there is no extension blocklist: `src/win-console-bridge.ps1` in this very repo
 * is a file a reader legitimately wants to look at.
 *
 * UNC and device paths (`\\server\share`, `\\?\UNC\...`, `\\.\pipe\x`) are refused outright:
 * opening one reaches off this machine, and a chat line is not a good enough reason.
 */
const fs = require('fs');
const path = require('path');

const MAX_PATH_LEN = 1024;
const MAX_LINE = 1e6;
const TWO_SEPS = /^[\\/]{2}/;
const DEVICE = /^[\\/]{2}\.[\\/]/;
const LONG_PATH = /^[\\/]{2}\?[\\/]/;
const DRIVE = /^[A-Za-z]:[\\/]/;

/**
 * The plain form of a Windows path, or null when it names something that is not a local file.
 * `\\?\C:\x` is just `C:\x`, while `\\.\pipe\x` is a device, `\\?\UNC\srv\share` and
 * `\\srv\share` are shares, and `\\?\GLOBALROOT\...` is the object namespace.
 */
function localPath(p) {
  const raw = String(p || '');
  if (DEVICE.test(raw)) return null;
  if (LONG_PATH.test(raw)) {
    const rest = raw.slice(4);
    return DRIVE.test(rest) ? rest : null;
  }
  return TWO_SEPS.test(raw) ? null : raw;
}

const deny = (status, error) => ({ ok: false, status, error });

/**
 * Where `file` points, relative to a room's `cwd`.
 *
 * An empty `file` means the room's own folder (the "เปิดโฟลเดอร์ใน VS Code" buttons). A named
 * file must resolve to a regular file that exists, and it may sit outside `cwd`: a room's chat
 * cites scratchpad screenshots, attachments and sibling repos, and those are the paths the
 * reader most wants to open. `inWorkspace` says which side of the room it landed on.
 */
function resolveOpenTarget({ cwd = '', file = '' } = {}) {
  const base = typeof cwd === 'string' ? cwd.trim() : '';
  const want = typeof file === 'string' ? file.trim() : '';
  if (want.length > MAX_PATH_LEN || base.length > MAX_PATH_LEN) return deny(400, 'path ยาวเกินไป');
  // A control character in a path is never a real file name; it is someone trying something.
  if (/[\u0000-\u001f]/.test(want)) return deny(400, 'path ไม่ถูกต้อง');

  const wanted = want ? localPath(want) : '';
  if (wanted === null) return deny(403, 'เปิด path แบบเครือข่าย (UNC) หรือ device ไม่ได้');
  if (!wanted && !base) return deny(404, 'Session not found');
  if (wanted && !base && !path.isAbsolute(wanted)) {
    return deny(400, 'path แบบ relative ต้องเปิดจากห้องที่รู้โฟลเดอร์ของมัน');
  }

  const resolved = localPath(path.resolve(base || process.cwd(), wanted || '.'));
  if (resolved === null) return deny(403, 'เปิด path แบบเครือข่าย (UNC) หรือ device ไม่ได้');

  // realpath follows symlinks and junctions, so the check below is on the file that really opens.
  let real;
  try {
    real = localPath(fs.realpathSync.native(resolved));
  } catch {
    return deny(404, wanted ? 'ไม่พบไฟล์นี้ในเครื่อง' : 'ไม่พบโฟลเดอร์ของห้องนี้');
  }
  if (real === null) return deny(403, 'เปิด path แบบเครือข่าย (UNC) หรือ device ไม่ได้');

  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return deny(404, 'ไม่พบไฟล์นี้ในเครื่อง');
  }
  if (wanted && !stat.isFile()) return deny(403, 'เปิดได้เฉพาะไฟล์ธรรมดา');
  if (!wanted && !stat.isDirectory() && !stat.isFile()) return deny(403, 'เปิดได้เฉพาะไฟล์ธรรมดา');

  let baseReal = '';
  try {
    baseReal = base ? localPath(fs.realpathSync.native(base)) || '' : '';
  } catch {
    baseReal = '';
  }
  const inWorkspace = Boolean(
    baseReal && (real === baseReal || real.toLowerCase().startsWith(baseReal.toLowerCase() + path.sep))
  );
  return { ok: true, targetPath: real, isFile: stat.isFile(), inWorkspace };
}

/** `vscode://file/C:/repo/src/a.js:12:3`, each segment percent-encoded so spaces survive. */
function vscodeFileUri(targetPath, { isFile = true, line = 1, column = 1 } = {}) {
  const uriPath = String(targetPath)
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => (/^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/')
    .replace(/^\/+/, '');
  if (!isFile) return `vscode://file/${uriPath}`;
  const at = (n) => Math.max(1, Math.min(MAX_LINE, Math.floor(Number(n) || 1)));
  return `vscode://file/${uriPath}:${at(line)}:${at(column)}`;
}

module.exports = { resolveOpenTarget, vscodeFileUri, MAX_PATH_LEN };
