const { spawn, execFile } = require('child_process');
const fs = require('fs');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAMED_KEYS = new Set(['enter', 'esc', 'escape', 'up', 'down', 'left', 'right', 'tab', 'space', 'ctrl-u', 'ctrl-x', 'ctrl-s']);
const APPROVAL_RE = /^(y|yes|approve)$/i;

/**
 * Quotes a value as a PowerShell single-quoted literal. PowerShell also treats the
 * Unicode quote characters U+2018..U+201B as single quotes, so those are doubled too.
 */
function psLiteral(value) {
  return `'${String(value ?? '').replace(/['‘’‚‛]/g, '$&$&')}'`;
}

/** Encodes a script for `powershell.exe -EncodedCommand` (base64 of UTF-16LE). */
function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Window titles go straight onto wt.exe's command line, where `;` separates sub-commands. */
function safeTitle(title) {
  return (
    String(title || 'Agent Room')
      .replace(/[;"\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, 80) || 'Agent Room'
  );
}

function resolveResumeId(session) {
  if (!session) return null;
  if (session.claudeSessionId && UUID_RE.test(session.claudeSessionId)) {
    return session.claudeSessionId;
  }
  return UUID_RE.test(session.id) ? session.id : null;
}

// Permission modes a background run may ask for. spawn() goes through a shell on Windows, so only
// these constants (never a caller's string) are ever added to the command line.
const HEADLESS_PERMISSION_MODES = new Set(['acceptEdits']);
const HEADLESS_EXIT_PREFIX = 'Process จบการทำงานด้วยรหัส';
const HEADLESS_ERROR_PREFIX = 'Claude ตอบกลับเป็นข้อผิดพลาด';

/** The Stop summary of a background run that ended without a result (a crash, a failed start). */
function headlessExitSummary(code) {
  return `${HEADLESS_EXIT_PREFIX} (exit code ${code})`;
}

/** The Stop summary of a background run whose result is an error (usage limit, API error). */
function headlessErrorSummary(text) {
  return `${HEADLESS_ERROR_PREFIX}: ${String(text || '').trim() || 'ไม่ทราบสาเหตุ'}`;
}

/** A background run that failed rather than answered: a quest stalls instead of moving on. */
function isHeadlessExitSummary(text) {
  return typeof text === 'string' && (text.startsWith(HEADLESS_EXIT_PREFIX) || text.startsWith(HEADLESS_ERROR_PREFIX));
}

/** Arguments for a background `claude -p` run of a room; the prompt itself goes to stdin. */
function headlessClaudeArgs(session, { permissionMode } = {}) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  const resumeId = resolveResumeId(session);
  if (resumeId) {
    args.unshift('--resume', resumeId);
  }
  if (HEADLESS_PERMISSION_MODES.has(permissionMode)) {
    args.push('--permission-mode', permissionMode);
  }
  return args;
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : fallback;
}

/**
 * Builds the PowerShell script for a new terminal tab. Every dynamic value is a quoted
 * literal and the script travels base64-encoded, so room names and paths are never parsed
 * as code by cmd.exe, wt.exe or PowerShell.
 */
function buildTerminalScript({ cwd, room, claudeArgs, banner }) {
  const lines = [
    `Set-Location -LiteralPath ${psLiteral(cwd)}`,
    `$env:AMC_ROOM = ${psLiteral(room)}`,
    `Write-Host ${psLiteral(banner)} -ForegroundColor Cyan`,
  ];
  if (claudeArgs) {
    lines.push(`& claude ${claudeArgs.map(psLiteral).join(' ')}`);
  }
  return lines.join('\n');
}

class CommandBridge {
  constructor(stateStore, consoleScanner = null) {
    this.store = stateStore;
    this.consoleScanner = consoleScanner;
    this.activeProcesses = new Map();
  }

  /**
   * Selects an interactive TUI option (1, 2, 3...) directly inside a running Claude CLI tab.
   */
  async selectInteractiveOption(sessionId, optionPayload = {}) {
    const session = this.store.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    const targetIndex = parsePositiveInt(
      optionPayload.targetIndex ?? optionPayload.index,
      1
    );
    const currentIndex = parsePositiveInt(
      optionPayload.currentIndex ??
        (session.interactivePrompt && session.interactivePrompt.currentIndex),
      1
    );
    const numberStr = String(optionPayload.number ?? targetIndex);
    const labelStr = optionPayload.label || `ตัวเลือกที่ ${numberStr}`;
    const selectedPatch = {
      status: 'working',
      workingSignalAt: new Date().toISOString(),
      statusLabel: `เลือก [${numberStr}. ${labelStr}] แล้ว`,
      pendingAction: null,
      interactivePrompt: null,
    };

    if (session.pid && this.consoleScanner) {
      const res = await this.consoleScanner.selectOption(
        session.pid,
        currentIndex,
        targetIndex,
        numberStr
      );
      if (res && res.ok) {
        this.store.updateSession(session.id, {
          ...selectedPatch,
          tldr: `✓ ส่งการเลือก "${numberStr}. ${labelStr}" เข้าหน้าจอ Terminal (PID ${session.pid}) เรียบร้อย`,
        });
        return {
          ok: true,
          delivered: true,
          transport: 'win32-console-input',
          message: `เลือก "${numberStr}. ${labelStr}" ส่งเข้า Terminal (PID ${session.pid}) สำเร็จ!`,
        };
      }
    }

    if (session.paneId) {
      const wezSent = await this._tryWezTermSend(session.paneId, numberStr);
      if (wezSent) {
        this.store.updateSession(session.id, {
          ...selectedPatch,
          tldr: `✓ ส่งตัวเลือก "${numberStr}. ${labelStr}" เข้า WezTerm Pane #${session.paneId} เรียบร้อย`,
        });
        return {
          ok: true,
          delivered: true,
          transport: 'wezterm-ipc',
          message: `เลือก "${numberStr}. ${labelStr}" ส่งเข้า WezTerm Pane #${session.paneId} สำเร็จ!`,
        };
      }
    }

    // No live transport reached the terminal: queue it, but keep the prompt visible
    // instead of pretending the choice was made.
    this.store.enqueueCommand(session.id, numberStr);
    return {
      ok: true,
      delivered: false,
      transport: 'mission-control-queue',
      message: `⏳ ยังส่งเข้า Terminal ของ ${session.room} ไม่ได้ — เก็บตัวเลือก "${numberStr}" ไว้ในคิวแล้ว`,
    };
  }

  /**
   * Empties the terminal's input box with Ctrl+U, which deletes to the start of the line and,
   * repeated, across lines; it does nothing on an empty box. (Ctrl+C would exit Claude on a
   * second press when the box is empty, and Esc Esc opens the rewind menu, so neither is used.)
   * The screen is read again to confirm the box is empty.
   */
  async clearTerminalInput(sessionId) {
    const session = this.store.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (!session.pid || !this.consoleScanner) {
      return { ok: false, delivered: false, message: `ไม่พบ terminal ของห้อง ${session.room}` };
    }
    const before = (session.terminalInput && session.terminalInput.text) || '';
    const presses = Math.min(40, before.split('\n').length + 2);
    for (let i = 0; i < presses; i++) {
      const res = await this.consoleScanner.sendKey(session.pid, 'ctrl-u');
      if (!res || !res.ok) return { ok: false, delivered: false, message: 'ล้างช่องพิมพ์ใน terminal ไม่สำเร็จ' };
    }
    await new Promise((r) => setTimeout(r, 350)); // let Claude redraw the box
    await this.consoleScanner.scanOnce();
    if (session.terminalInput && session.terminalInput.text) {
      return {
        ok: false,
        delivered: false,
        message: 'ยังมีข้อความเหลือในช่องพิมพ์ของ terminal ลองลบใน terminal เอง',
      };
    }
    return { ok: true, delivered: true, message: 'ล้างช่องพิมพ์ใน terminal แล้ว' };
  }

  /**
   * Applies a multi-select answer in one go: Enter on each option whose tick should flip
   * (positions are arrow-key positions, top = 1), then moves on to the next question. Older
   * Claude Code ends the checkboxes with a "Next" row (Enter on it); newer versions have none,
   * and the tab bar on top ("←  ☒ สี  ☐ ผลไม้  ✔ Submit  →") moves on with →. With neither on
   * screen only the ticks are sent.
   * The dashboard collects the ticks first, so the terminal is driven once instead of per click.
   */
  async applyMultiSelect(sessionId, { toggles, currentIndex, nextIndex }) {
    const session = this.store.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }
    if (!session.pid || !this.consoleScanner) {
      return {
        ok: false,
        delivered: false,
        message: `ไม่พบ terminal ของห้อง ${session.room} ที่เปิดอยู่ จึงส่งคำตอบไม่ได้`,
      };
    }
    const incomplete = { ok: false, delivered: false, message: 'ส่งคำตอบเข้า terminal ไม่ครบ ลองตรวจในหน้าต่าง terminal' };
    const prompt = session.interactivePrompt || {};
    let cursor = currentIndex;
    const steps = [...toggles].sort((a, b) => a - b);
    if (nextIndex) steps.push(nextIndex);
    for (const target of steps) {
      const res = await this.consoleScanner.selectOption(session.pid, cursor, target, String(target));
      if (!res || !res.ok) return incomplete;
      cursor = target;
    }
    // No "Next" row: → to the next tab (the next question, or the submit step after the last).
    const byTab = !nextIndex && Boolean(prompt.tabBar);
    if (byTab) {
      // From one of Claude's options: on the terminal's own rows ("Type something" is a text box)
      // the arrow may not reach the tabs. They sit below Claude's options, so go up to the last one.
      const own = (prompt.options || []).filter((o) => o.claude).map((o) => o.index);
      const lastOwn = own.length ? Math.max(...own) : cursor;
      for (; cursor > lastOwn; cursor--) {
        const res = await this.consoleScanner.sendKey(session.pid, 'up');
        if (!res || !res.ok) return incomplete;
      }
      const res = await this.consoleScanner.sendKey(session.pid, 'right');
      if (!res || !res.ok) return incomplete;
    }
    this.store.updateSession(session.id, {
      tldr: `✓ ส่งคำตอบแบบเลือกหลายข้อเข้า Terminal (PID ${session.pid}) แล้ว`,
    });
    const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
    const toSubmitStep = questions.length > 0 && prompt.activeQuestion === questions.length - 1;
    return {
      ok: true,
      delivered: true,
      transport: 'win32-console-key',
      message: !(nextIndex || byTab)
        ? 'อัปเดตตัวเลือกแล้ว'
        : toSubmitStep
          ? 'ส่งคำตอบแล้ว ไปหน้าตรวจคำตอบก่อนส่ง'
          : 'ส่งคำตอบแล้ว ไปข้อถัดไป',
    };
  }

  /**
   * Presses Claude Code's "send queued messages now" chord (Ctrl+X Ctrl+S) in the room's terminal.
   *
   * Claude Code queues a message typed while it works and delivers it when the turn ends; this
   * chord delivers it at once. What happens to the running turn is Claude Code's call: work that
   * can move to the background (shell commands, sub-agents) keeps running and the message is read
   * in the same turn; a turn that is only writing a reply is interrupted and the message goes
   * next. (code.claude.com/docs/en/interactive-mode, "Queue messages while Claude works";
   * `chat:sendNow`, Claude Code 2.1.275+.) Ctrl+Enter is the same action, but terminals without
   * extended keys deliver it as a plain Enter, so the chord is what gets sent.
   *
   * Only the key is pressed: the queue stays Claude Code's, so a chord that does not land leaves
   * the message waiting exactly as before.
   */
  async sendQueuedNow(sessionId) {
    const session = this.store.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (!session.pid || !this.consoleScanner) {
      return {
        ok: false,
        delivered: false,
        transport: 'none',
        message: `ไม่พบ terminal ของห้อง ${session.room} จึงกดส่งคิวให้ไม่ได้`,
      };
    }
    if (!(session.queuedMessages || []).length) {
      return { ok: false, delivered: false, transport: 'none', message: 'ไม่มีข้อความรออยู่ในคิว' };
    }
    for (const key of ['ctrl-x', 'ctrl-s']) {
      const res = await this.consoleScanner.sendKey(session.pid, key);
      if (!res || !res.ok) {
        return {
          ok: false,
          delivered: false,
          transport: 'win32-console-key',
          message: 'กดปุ่มส่งคิวเข้า terminal ไม่สำเร็จ ข้อความยังรออยู่ในคิวเหมือนเดิม',
        };
      }
    }
    return {
      ok: true,
      delivered: true,
      transport: 'win32-console-key',
      message: 'สั่ง Claude ให้ส่งข้อความในคิวทันทีแล้ว (Ctrl+X Ctrl+S)',
    };
  }

  /**
   * Sends a special TUI navigation key (up, down, enter, esc, space, 1, 2, 3) to the terminal tab.
   */
  async sendTerminalKey(sessionId, keyName) {
    const session = this.store.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    const key = String(keyName || '').toLowerCase();
    if (!NAMED_KEYS.has(key) && key.length !== 1) {
      return {
        ok: false,
        transport: 'none',
        message: `ไม่รองรับปุ่ม "${keyName}"`,
      };
    }

    if (session.pid && this.consoleScanner) {
      const res = await this.consoleScanner.sendKey(session.pid, key);
      if (res && res.ok) {
        return {
          ok: true,
          delivered: true,
          transport: 'win32-console-key',
          message: `ส่งปุ่ม [${key.toUpperCase()}] เข้า Terminal (PID ${session.pid}) สำเร็จ`,
        };
      }
    }

    return {
      ok: false,
      transport: 'none',
      message: `ไม่พบ Process claude.exe ที่กำลังเปิดอยู่ของห้องนี้ (สามารถกดปุ่ม "🔄 กู้คืน / เปิดต่อใน Terminal" ได้ครับ)`,
    };
  }

  /**
   * Dispatches a text command or approval to a session using the best available transport.
   */
  async dispatchCommand(sessionId, commandText, options = {}) {
    const session = this.store.getOrCreateSession(sessionId, {
      cwd: options.cwd,
      room: options.room,
    });

    const trimmed = String(commandText || '').trim();
    if (!trimmed) {
      throw new Error('Command text cannot be empty');
    }

    const mode = options.mode || 'auto';
    // Plain text such as "1" or "ok" is only an approval when the room is actually waiting for one.
    const isApproval =
      Boolean(options.isApproval) ||
      (Boolean(session.pendingAction) && APPROVAL_RE.test(trimmed));

    if (session.interactivePrompt && /^[1-9]$/.test(trimmed)) {
      const idx = Number(trimmed);
      const matchedOpt = (session.interactivePrompt.options || []).find(
        (o) => o.index === idx || o.number === trimmed
      );
      return this.selectInteractiveOption(session.id, {
        targetIndex: idx,
        currentIndex: session.interactivePrompt.currentIndex || 1,
        number: trimmed,
        label: matchedOpt ? matchedOpt.label : `ตัวเลือก ${trimmed}`,
      });
    }

    if (!options.runHeadless && session.pid && this.consoleScanner) {
      // The person chose to replace what was left unsent in the terminal's input box.
      if (options.clearFirst) {
        const cleared = await this.clearTerminalInput(session.id);
        if (!cleared.ok) return cleared;
      }
      const sent = await this.consoleScanner.sendText(session.pid, trimmed);
      if (sent && sent.ok) {
        session.lastTypedText = trimmed; // to recognise it if it ends up unsent in the input box
        // As Claude Code takes it: a local command (/effort, /model, /usage) starts no turn, and a
        // message sent mid-turn waits in Claude's queue (see StateStore.recordSentPrompt).
        this.store.recordSentPrompt(session.id, trimmed);
        return {
          ok: true,
          delivered: true,
          transport: 'win32-console-input',
          message: `ส่งคำสั่ง "${trimmed}" เข้าหน้าจอ Claude Terminal (PID ${session.pid}) โดยตรงเรียบร้อย!`,
        };
      }
    }

    const recordPrompt = ({ viaTerminal = true } = {}) =>
      this.store.recordSentPrompt(
        session.id,
        isApproval ? `[Approved] ${session.pendingAction || trimmed}` : trimmed,
        { viaTerminal }
      );

    if ((mode === 'auto' || mode === 'wezterm') && session.paneId) {
      const wezSent = await this._tryWezTermSend(session.paneId, trimmed);
      if (wezSent) {
        recordPrompt();
        return {
          ok: true,
          delivered: true,
          transport: 'wezterm-ipc',
          message: `ส่งคำสั่งเข้า WezTerm Pane #${session.paneId} เรียบร้อย`,
        };
      }
    }

    if (mode === 'claude-resume' || options.runHeadless) {
      recordPrompt({ viaTerminal: false });
      this._spawnClaudeHeadless(session, trimmed, { permissionMode: options.permissionMode });
      return {
        ok: true,
        delivered: true,
        transport: 'claude-headless-resume',
        message: `สั่งรัน Claude CLI ต่อเนื่องจาก Session (${session.id}) ในพื้นหลังแล้ว`,
      };
    }

    // The wrapper (`amc run`) and hooks pick commands up from the queue on their next poll.
    if ((mode === 'auto' || mode === 'wrapper') && session.wrapperConnected) {
      this.store.enqueueCommand(session.id, trimmed);
      recordPrompt();
      return {
        ok: true,
        delivered: true,
        transport: 'amc-wrapper',
        message: `ส่งคำสั่งเข้า Terminal Wrapper (${session.room}) เรียบร้อย`,
      };
    }

    // A caller that handles "not delivered" itself (a guild quest stalls and sends again on
    // "ทำต่อ") must not leave the prompt queued, or it could arrive later on its own.
    if (options.noQueue) {
      return {
        ok: true,
        delivered: false,
        transport: 'none',
        message: `ยังส่งเข้า Terminal ของ ${session.room} ไม่ได้`,
      };
    }

    this.store.enqueueCommand(session.id, trimmed);
    return {
      ok: true,
      delivered: false,
      transport: 'mission-control-queue',
      message: `⏳ ยังส่งเข้า Terminal ของ ${session.room} ไม่ได้ — เก็บคำสั่งไว้ในคิว (ลองกด "🔄 กู้คืน / เปิดต่อใน Terminal" หรือเปิดโหมด Headless)`,
    };
  }

  _tryWezTermSend(paneId, text) {
    if (!/^\d+$/.test(String(paneId))) return Promise.resolve(false);
    return new Promise((resolve) => {
      execFile(
        'wezterm',
        [
          'cli',
          'send-text',
          '--pane-id',
          String(paneId),
          '--no-paste',
          `${text}\r`,
        ],
        { timeout: 2000 },
        (err) => {
          resolve(!err);
        }
      );
    });
  }

  _spawnClaudeHeadless(session, promptText, options = {}) {
    const cwd =
      session.cwd && fs.existsSync(session.cwd) ? session.cwd : process.cwd();

    // The prompt is written to stdin rather than passed as an argument: on Windows `claude`
    // is often a .cmd shim that needs a shell, and nothing user-supplied may reach that shell.
    const args = headlessClaudeArgs(session, options);

    try {
      const child = spawn('claude', args, {
        cwd,
        shell: process.platform === 'win32',
        windowsHide: true,
        env: {
          ...process.env,
          AMC_ROOM: session.room,
        },
      });

      this.activeProcesses.set(session.id, child);
      child.stdin.on('error', () => {});
      child.stdin.end(promptText, 'utf8');

      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.trim().startsWith('{')) continue;
          try {
            const evt = JSON.parse(line);
            this._handleClaudeStreamJson(session.id, evt);
          } catch {}
        }
      });

      child.on('error', (err) => {
        this.activeProcesses.delete(session.id);
        this.store.updateSession(session.id, {
          status: 'error',
          statusLabel: 'รัน Claude CLI ไม่สำเร็จ',
          tldr: `เกิดข้อผิดพลาด: ${err.message}`,
        });
      });

      child.on('close', (code) => {
        // A newer run of this room took over while this one was exiting: its exit is not the
        // room's turn ending, and the newer run's entry must stay.
        if (this.activeProcesses.get(session.id) !== child) return;
        this.activeProcesses.delete(session.id);
        this.store.processHookEvent({
          session_id: session.id,
          cwd,
          hook_event_name: 'Stop',
          summary: code === 0 ? undefined : headlessExitSummary(code),
        });
      });
    } catch (err) {
      this.store.updateSession(session.id, {
        status: 'error',
        statusLabel: 'รัน Claude CLI ไม่สำเร็จ',
        tldr: `เกิดข้อผิดพลาด: ${err.message}`,
      });
    }
  }

  _handleClaudeStreamJson(sessionId, evt) {
    if (!evt || typeof evt !== 'object') return;
    // A room that had no Claude session yet takes the one this run started: the next background
    // run resumes it, and the run's own hook events (keyed by that id) find this room.
    if (typeof evt.session_id === 'string' && UUID_RE.test(evt.session_id)) {
      const room = this.store.sessions.get(sessionId);
      if (room && !room.claudeSessionId) {
        this.store.updateSession(sessionId, { claudeSessionId: evt.session_id });
      }
    }
    if (
      evt.type === 'assistant' &&
      evt.message &&
      Array.isArray(evt.message.content)
    ) {
      for (const block of evt.message.content) {
        if (block.type === 'tool_use') {
          this.store.processHookEvent({
            session_id: sessionId,
            hook_event_name: 'PreToolUse',
            tool_name: block.name,
            tool_input: block.input || {},
            tool_use_id: block.id,
          });
        } else if (block.type === 'text' && block.text) {
          this.store.updateSession(sessionId, {
            tldr: block.text.slice(0, 220),
          });
        }
      }
    } else if (evt.type === 'result' && evt.result) {
      // An error result (usage limit, API error) is not an answer: say so, so a quest stalls.
      const failed = evt.is_error === true || /^error/i.test(String(evt.subtype || ''));
      const text = failed ? headlessErrorSummary(evt.result) : String(evt.result);
      this.store.processHookEvent({
        session_id: sessionId,
        hook_event_name: 'Stop',
        summary: text.slice(0, 220),
        // The whole answer, for readers that need its last line (a quest's verdict).
        last_assistant_message: text,
      });
    }
  }

  /**
   * Opens or resumes a Session in a new Windows Terminal tab.
   * If `options.resume` is true:
   * - Uses `claude --resume <claudeSessionId>` if a specific UUID was recorded,
   * - Or `claude --continue` to resume the latest conversation in that folder.
   */
  openTerminalTab(sessionId, options = {}) {
    const session = this.store.sessions.get(sessionId);
    const cwd =
      (session && session.cwd && fs.existsSync(session.cwd) && session.cwd) ||
      (options.cwd && fs.existsSync(options.cwd) && options.cwd) ||
      process.cwd();
    const roomTitle = safeTitle((session && session.room) || options.room);

    let claudeArgs = null;
    if (options.resume) {
      const resumeId = resolveResumeId(session);
      claudeArgs = resumeId ? ['--resume', resumeId] : ['--continue'];
    } else if (options.autoRunClaude) {
      claudeArgs = [];
    }
    const claudeCmd = ['claude', ...(claudeArgs || [])].join(' ');

    if (session && options.resume) {
      this.store.updateSession(session.id, {
        lifecycle: 'live',
        status: 'idle',
        statusLabel: 'กำลังกู้คืน Session ใน Terminal...',
        closedAt: null,
        tldr: `กำลังเปิดหน้าต่าง Terminal ที่ ${cwd} พร้อมคำสั่ง "${claudeCmd}"`,
      });
    }

    return new Promise((resolve) => {
      if (process.platform !== 'win32') {
        return resolve({
          ok: false,
          launcher: 'manual',
          message: `กรุณาเปิด Terminal ที่โฟลเดอร์ ${cwd} แล้วรัน ${claudeCmd}`,
        });
      }

      const banner = claudeArgs
        ? `🎛️ Resuming Session in Agent Mission Control: ${roomTitle}`
        : `🎛️ Connected to Agent Mission Control: ${roomTitle} (พิมพ์ claude หรือ claude --continue เพื่อเริ่มงาน)`;
      const encoded = encodePowerShell(
        buildTerminalScript({ cwd, room: roomTitle, claudeArgs, banner })
      );
      const psArgs = ['-NoExit', '-EncodedCommand', encoded];

      execFile(
        'wt.exe',
        ['-w', '0', 'new-tab', '--title', roomTitle, 'powershell.exe', ...psArgs],
        (wtErr) => {
          if (this.consoleScanner) {
            setTimeout(() => this.consoleScanner.scanOnce(), 1500);
          }
          if (!wtErr) {
            return resolve({
              ok: true,
              launcher: 'windows-terminal',
              command: claudeCmd,
              message: options.resume
                ? `กู้คืนห้อง "${roomTitle}" (${claudeCmd}) ใน Windows Terminal Tab ใหม่แล้ว!`
                : `เปิด Tab "${roomTitle}" ใน Windows Terminal แล้ว`,
            });
          }

          // Without Windows Terminal: a detached PowerShell gets its own console window.
          // Spawned directly (no cmd.exe `start`), so the title is never shell-parsed.
          try {
            spawn('powershell.exe', psArgs, {
              cwd,
              detached: true,
              stdio: 'ignore',
            }).unref();
          } catch (err) {
            return resolve({
              ok: false,
              launcher: 'none',
              message: `เปิด Terminal ไม่สำเร็จ: ${err.message}`,
            });
          }

          resolve({
            ok: true,
            launcher: 'powershell',
            command: claudeCmd,
            message: `เปิดหน้าต่าง PowerShell สำหรับ "${roomTitle}" แล้ว`,
          });
        }
      );
    });
  }
}

module.exports = {
  CommandBridge,
  psLiteral,
  encodePowerShell,
  buildTerminalScript,
  safeTitle,
  resolveResumeId,
  headlessClaudeArgs,
  headlessExitSummary,
  headlessErrorSummary,
  isHeadlessExitSummary,
};
