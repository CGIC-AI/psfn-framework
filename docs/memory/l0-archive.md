---
type: concept
title: Memory L0
description: L0 is the append-only autobiographical archive — per-channel signed JSONL session history on the filesystem, plus the memories.jsonl mutation ledger as an audit mirror. Filesystem truth; never rewritten; projections rebuild from it.
tags: [memory, l0, jsonl, session-archive, filesystem-truth, mutation-ledger, fail-closed]
generated: { by: "openwiki/0.4.3", at: "2026-08-28T13:30:04.287Z" }
---

# Memory L0

L0 is canonical lived history. It is not a cache, not a search index, and not
a restore primitive for L0.1 or L2.

See [Memory](overview.md) for the three-layer map, [Memory L0.1](l01-episodes.md)
for episodic landmarks, and [Memory L2](l2-typed.md) for typed long-term rows.

## What L0 is

| Piece | Path / owner | Role |
| --- | --- | --- |
| Session archive | per-channel signed JSONL under the session store | Authoritative autobiographical history (`filesystem_truth`) |
| Memory mutation ledger | `state/notes/memories.jsonl` | Append-only audit/export mirror of L2 mutations — **not** the L2 restore primitive |

Charter §6.27: do not call these a **journal**. Journal means companion-authored
personal Markdown writing ([Journal](../faculties/journal.md)). L0 is the
**L0 session archive** and the **memory mutation ledger**.

## Invariants

- Append-only. Repair rebuilds derived state **from** L0. It never rewrites L0.
- `session_messages_projection` is rebuildable search state, never L0 authority
  ([Memory projection](projection.md)).
- No SQLite runtime. Persistence rejects any other backend at startup
  (`src/persistence/postgres/parity-matrix.ts`).
- HMAC verification is on when a session keyring is configured
  (`src/persistence/sessions/store/journal-runtime.ts`).

## Session archive

Owned by `src/persistence/sessions/store.ts` and
`src/persistence/sessions/store/journal-runtime.ts`. Opened through
`SessionJournalRuntime` / `createFilesystemSessionArchivePort`.

`state/sessions/_channel_index.json` lists the conversations: the files of each
one, how many messages it has, its last message, and the state the files were in
when that was read. It is derived. An entry that is missing or does not describe
its files as they are now is made again from them.

- A process keeps the list in memory and reads the file again only when somebody
  else has written it (`refreshChannelIndex` in
  `src/persistence/sessions/store/channel-index-storage.ts`).
- Several processes write the list. Each one holds `_channel_index.json.write-lock`,
  reads the file, changes only its own entries and writes once. What it found out
  without the lock of the conversation counts only while the files are still as
  it saw them.
- A question about all conversations takes one listing of the folder and one look
  at the state of each file. It opens only the files that have changed since.

Sealed JSONL segments follow `<stem>.NNNNN.jsonl` discovered from the directory
listing — higher numbers are newer, there is **no manifest**, and scanners claim
file identity (`dev:ino`) so a rotated file fails closed
(`src/persistence/jsonl-segments.ts`).

### Turn records

Beside the chat, each finished turn is appended to
`state/sessions/_turn_records/<channel>.jsonl` with everything that was captured
for it: prompt, tool definitions, context
(`src/persistence/sessions/turn-records.ts`). These files are only written.
Whatever asks about recorded turns — the jobs after an answer, a start looking
for work that was never handed over, the app's history, Garden — reads their copy
in the companion's schema: `session_turn_records` has one row per line without
the captured parts, `session_turn_record_files` says how much of each file the
rows cover (`src/persistence/sessions/turn-record-store.ts`).

- The row is written right after the line, before a background job is queued. If
  that fails, the file is longer than what the database covers, and the next
  question has the difference read before it is answered.
- Every question compares the files' names, sizes and times with what is covered.
  That opens none of them. A helper process reads what is missing
  (`src/persistence/sessions/turn-record-catch-up.ts`): everything once when a
  companion first starts with these tables, or what an older database backup
  lacks. A file that was replaced or shortened is read again from its beginning.
- A line that a stopped writer left unfinished is ended by the next append, so
  that only its own turn is lost.
- A row holds a text only where the chat does not hold the same one. Texts leave
  the table in the transaction that takes their message out of the chat.
- One line of a file is read for what its row does not have: the captured prompt
  of a turn that somebody opens in Garden, and the texts of an old record that
  does not say which messages are its own.

## Memory mutation ledger

Every L2 mutation also appends to `state/notes/memories.jsonl` through
`MemoryJournal` (`src/faculties/memory/journal.ts`): `insert`, `soft_delete`,
and `restore` events. The file header states it is an audit/export aid, not the
authoritative L2 restore primitive: embeddings, evolution links, and Postgres
tables restore from encrypted `pg_dump` backups.

Path: `resolveMemoryJournalPath` →
`resolveCompanionStateDir(companionDataDir)/notes/memories.jsonl`
(`src/persistence/layout.ts`). Backup verification uses its line count. Repair
scripts may rebuild empty `provenance_json` from it. Nothing replays it as a
restore.

## Who writes L0

Turn execution records user and assistant entries through `SessionManager`
(`src/core/session/`). Attribution guards keep scheduler/internal origin from
being recorded as Partner speech ([Attribution](../security/attribution.md),
[Session](../runtime/session.md)).

## Related

- [Memory](overview.md)
- [Memory L0.1](l01-episodes.md)
- [Memory L2](l2-typed.md)
- [Memory projection](projection.md)
- [Memory persistence authority](persistence-authority.md)
