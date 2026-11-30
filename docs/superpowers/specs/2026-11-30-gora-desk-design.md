# Gora desk: work your Gora cards from the dashboard

Date: 2026-11-30. Status: approved for build (the user handed the design over: "นายสามารถออกแบบให้ดีกว่านี้ได้ ดำเนินการได้เลย").

## Goal

One place to work the Gora cards assigned to me, instead of switching between Gora, the terminal and
the dashboard. From a card I can hand it to a Claude room, press one of a few steps (find the root
cause, propose a fix, start fixing, or my own instruction), read the answer, and post it to the card
as a comment. Nothing reaches the card until I confirm it. Every card shows which room holds it and
which step it is on.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| How the server reads Gora | Gora's REST API (`https://gora-api.go5.li`) with my personal access token | Fast and free. Going through Claude and the Gora MCP for every list would cost a turn per refresh. |
| Where the token lives | `<dataDir>/gora.json`, file mode 0600, next to the existing API token | The browser never receives it. `GET /api/gora/status` says only whether one is set and whose it is. |
| What Claude may write to Gora | Nothing. Each step's prompt says Gora is read-only for it | The only write is the comment I confirm. No agent-session panel, no status change, no comment from Claude itself. |
| What a step is | One button, one prompt, one turn. The answer becomes a draft comment | Matches how I already work a card, and keeps each step reviewable. No automatic chaining. |
| Concurrency | One running step per card, and the room must be idle to start one | A prompt queued behind another turn would mix two answers. |
| Which room works a card | A live room I pick, or a new terminal room opened in the project's folder | The folder for a project is remembered from the last room I bound for it. |
| How the dashboard learns who holds a card | The run is mirrored onto the room as `session.card` | The existing snapshot and SSE stream carry it, like `session.quest` for guild quests. |
| Comment format | The server turns my confirmed Markdown into a ProseMirror doc, the format Gora stores | Existing comments on cards (Night Watch, RebornX) are stored that way, so it renders for sure. |

## Gora API (verified 2026-11-30)

Base `https://gora-api.go5.li`. Web app `https://gora.go5.li`; a card opens at
`https://gora.go5.li/work-items/<KEY>`. `GET /api/me` answers 200 even without a token, with
`userId: null`; a valid token answers my `userId` and `displayName`. Personal access tokens are made
in the Gora web app (not by an agent). Send `Authorization: Bearer <token>`.

| Use | Request | Notes |
|---|---|---|
| Who am I | `GET /api/me` | `{ userId, email, displayName, ... }` |
| My open cards | `GET /api/work-items?assigneeIds=@me&complete=false&orderBy=rank&take=100&skip=N` | `{ total, items: [...] }`. Page until `total` (cap 300). Each item has `key, projectKey, projectName, summary, typeKey, typeName, statusKey, statusName, statusCategoryKey, priorityKey, priorityName, assigneeName, updatedAt, createdAt, sprintName, parentKey, parentSummary`. `orderBy=rank` is the order Gora's board shows. |
| My cards done this sprint | `GET /api/work-items?assigneeIds=@me&complete=true&sprintKey=(active)&orderBy=rank&take=100` | The board's Done column. |
| A project's boards | `GET /api/boards?projectKey=<key>` | Each board has `position`, `columns: [{ name, position, statusKeys }]` and `runningSprints: [{ name }]`. The one at position 0 is the board Gora opens (CPT: To Do, In Progress, Ready to Verify, Testing, Waiting to Deploy, Done). |
| One card | `GET /api/work-items/{key}` | Adds `description` (null, plain text, or a ProseMirror JSON string), `commentCount`, `availableTransitions`, `fields`, ... |
| Latest comments | `GET /api/work-items/{key}/comments?order=newest&take=5` | Array of `{ id, authorName, authorIsServiceAccount, body, createdAt }`. `body` is a ProseMirror JSON string: `{"type":"doc","content":[...]}` with nodes `paragraph, heading(attrs.level), bullet_list, ordered_list, list_item, code_block, table, table_row, table_header, table_cell, image, hard_break`, and marks `strong, em, code, link(attrs.href)`. |
| Post a comment | `POST /api/work-items/{key}/comments` body `{ "body": "<ProseMirror JSON string>" }` | Internal by default. Answers the comment, with its `id`. |

## Data

```js
// <dataDir>/gora.json (mode 0600). Never sent to the browser.
{ apiBase, webBase, token, me: { id, name }, folders: { [projectKey]: absolutePath } }

// <dataDir>/gora-desk.json: one run per card key that has ever been worked from here.
Run = {
  key, summary, projectKey,
  sessionId,              // the room that holds the card, or null
  steps: Step[],          // oldest first, at most 30 kept
  createdAt, updatedAt,
}
Step = {
  id, kind,               // 'investigate' | 'plan' | 'fix' | 'ask'
  note,                   // my extra words (the whole instruction for 'ask')
  state,                  // 'running' | 'answered' | 'failed'
  sentAt, answeredAt,
  answer,                 // Claude's full reply, as the Stop hook gave it
  draft,                  // the part meant for the card (see below)
  error,                  // why it failed
  comment,                // null | { body, postedAt, commentId }
}

// Mirrored onto the room so the snapshot shows who holds what:
session.card = { key, summary, stepKind, stepLabel, state } | null
```

Step kinds are one table (`STEP_KINDS`), each with a Thai label and a prompt builder:

| kind | label | asks Claude to |
|---|---|---|
| `investigate` | หา root cause | Read the card and its comments, trace the problem in this repository, name the root cause with evidence (file:line, data, logs). Change no code. |
| `plan` | เสนอวิธีแก้ | Propose ways to fix it, recommend one, list the files it touches, the risks and how to verify. Change no code. |
| `fix` | เริ่มแก้ไข | Work on a new branch from the main branch (unless already on one for this card), make the fix, run the tests, report what changed and how it was verified. No push, no merge. |
| `ask` | สั่งเอง | My own instruction, with the same card context. |

Before each step the server writes the card to `<dataDir>/gora-cards/<KEY>.md`: key, summary, type,
status, priority, link, the description (as text, cut at 20000 characters) and the five latest
comments (as text, cut at 4000 characters each). The typed prompt carries the key, summary, type,
status, priority and link, and points at that file, so it stays under 1500 characters however long
the card is. Typed into a console, a long prompt can outrun the bridge's 5 s wait for Claude to read
it, and its Enter then lands inside the text and nothing is sent. The prompt
says: Gora is read-only for you here; you may read the card with the Gora tools if you have them,
but do not comment, change status or start an agent session; the person posts after review. It asks
Claude to end with a section headed `## สรุปสำหรับการ์ด` written so it can go on the card as-is.

The draft is that section (from the heading to the end of the answer, heading itself dropped) when
present, else the whole answer. A footer line `— สรุปโดย Claude ผ่าน Agent Mission Control` is
appended to the draft; I can edit or delete it before posting.

## Flow

1. **Setup.** The tab shows a setup card until a token is saved. I paste a token, the server checks
   it with `GET /api/me` (a null `userId` is a refusal), saves it and answers my name.
2. **Board.** My cards in columns by status, laid out like Gora's own board (added 2026-11-30 after
   the first look: "จัด layout ให้เหมือน jira เลยที่จะแยกตาม state"). The columns are the shown
   projects' first boards, empty ones included, merged by name; a status no column holds gets a
   column of its own, placed by its category. Cards keep Gora's rank order. Above the board: search
   over key and summary, a sprint filter that opens on the running sprint (with "ทุก sprint", each
   other sprint and "ไม่อยู่ใน sprint", each with a count), a project filter and "มีห้องรับผิดชอบ".
   A card shows its summary, type, key, priority and age, and, when a room holds it, the room's
   name, the current step and its state. The list is cached for 60 s on the server; a refresh
   button forces a fetch.
3. **Card.** A panel over the board (Esc or the scrim closes it). The left column is the card:
   description, the steps Claude did on it, and the 20 latest comments, newest first, each with
   its author's initials and time. The server draws descriptions and comments from Gora's stored
   doc into escaped HTML (real tables, headings, lists, quotes, code, mentions, attachment names;
   a link keeps only an http(s) or mailto address), so they read as they do on the card; a long
   comment opens folded. The right column has the details (status, priority, type, sprint,
   parent, project, dates) and "สั่ง Claude": the room that holds it (with a button to open its
   chat), or a picker of live rooms plus "เปิดห้องใหม่" in the project's folder.
4. **Step.** The three step buttons and a box for my own instruction. Pressing one sends the prompt
   to the room (`bridge.dispatchCommand(..., { noQueue: true })`), records the step as `running`,
   and the card and the room both show it. Refused with a reason: no room, room not live or without
   a terminal, room busy (status `working`), a step already running, usage hold.
5. **Answer.** On the room's next `Stop` hook the step becomes `answered`, with the reply and its
   draft. The room closing or being archived fails a running step.
   A running step whose `Stop` never comes can be cancelled from the card ("ยกเลิกขั้นนี้"). That only
   frees the card for the next step; Claude is not interrupted (Esc in the room does that).
6. **Post.** "ส่งเป็น comment" opens a dialog with the draft in an editable box, the card key and a
   preview. Only the dialog's confirm button posts. On success the step shows when it was posted;
   on failure the dialog stays open with the error. A posted step can be posted again only on
   purpose (the button reads "ส่งอีกครั้ง").

## Server

- `src/gora-client.js`: REST client (`me`, `listAssigned`, `getItem`, `listComments`, `addComment`),
  `fetch` with a 15 s timeout, errors as `GoraError(status, message)`. Base URL injectable for tests.
- `src/gora-doc.js`: ProseMirror doc to readable text (for display and prompts), Markdown to
  ProseMirror doc (for posting). Plain strings pass through as text.
- `src/gora-desk.js`: config, runs, `STEP_KINDS`, prompt building, the step state machine, the store
  listener for `Stop`/`SessionEnd`/archive/merge, the `session.card` mirror. Persists like
  `quest-runner.js` does.
- Routes in `src/server.js`, behind the same token check as every `/api` route:

| Route | Does |
|---|---|
| `GET /api/gora/status` | `{ configured, me, webBase }` |
| `POST /api/gora/config` `{ token }` | Check and save; `{ token: "" }` signs out |
| `GET /api/gora/cards[?refresh=1]` | `{ cards, boards, fetchedAt }`, each card with its run summary; `boards[projectKey] = { name, columns: [{ name, statusKeys }], sprints }` |
| `GET /api/gora/cards/:key` | `{ card, comments, run }`; `card.descriptionHtml` and each comment's `html` are the drawn doc (null for plain text) |
| `POST /api/gora/cards/:key/room` `{ sessionId }` | Bind a live room; remembers its folder for the project |
| `POST /api/gora/cards/:key/open-room` `{ cwd }` | Open a terminal room in that folder and bind it |
| `POST /api/gora/cards/:key/steps` `{ kind, note }` | Start a step |
| `POST /api/gora/cards/:key/cancel` `{ stepId }` | Give up on a running step |
| `POST /api/gora/cards/:key/comment` `{ stepId, body }` | Post the confirmed comment |

## Not in this version

Status transitions, the Gora agent-session panel, assigning cards to other people, attachments and
images, cards not assigned to me. Each is a small addition on the same client once the desk is in
use.

## Testing

Unit tests run against a fake Gora HTTP server and a stub bridge; nothing talks to the real Gora or
to a real `claude`. A headless Chrome run drives the tab end to end on a seeded fixture.
