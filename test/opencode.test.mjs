import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const cleanups = new Set();
async function load(entry) {
  const built = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"] });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  if (module.exports.clearOpencodeCaches) cleanups.add(module.exports.clearOpencodeCaches);
  return module.exports;
}

// Tables as OpenCode creates them (packages/core/src/database: schema.gen.ts for the current
// layout, the first migration for the legacy one), trimmed to the columns that matter here.
const V2_SCHEMA = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, slug text NOT NULL, directory text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);`;
const V2_PARTS = `
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, CONSTRAINT session_part_pk PRIMARY KEY(message_id, ordinal));
  CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal);`;
const V1_SCHEMA = `
  CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, slug text NOT NULL, directory text NOT NULL, title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
  CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
  CREATE INDEX part_message_id_id_idx ON part (message_id, id);`;

const T = Date.parse("2026-10-04T10:00:00Z");
const json = async (file, value) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, JSON.stringify(value)); };

/** An isolated Paseo home and OpenCode data directory. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "paseo-opencode-test-"));
  const keys = ["PASEO_HOME", "OPENCODE_DATA_DIR", "OPENCODE_DB", "XDG_DATA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.OPENCODE_DATA_DIR = join(root, "data");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.CODEX_HOME = join(root, "codex");
  await mkdir(join(root, "data", "opencode"), { recursive: true });
  await json(join(process.env.PASEO_HOME, "daemon", "projects", "projects.json"), []);
  await json(join(process.env.PASEO_HOME, "daemon", "projects", "workspaces.json"), [{ workspaceId: "w1", cwd: "/fixture" }]);
  const databases = [];
  const f = {
    root,
    cacheDir: join(root, "paseo", "plugin-data", "agents-history", "opencode-cache"),
    database(name = "opencode.db") {
      const db = new DatabaseSync(join(root, "data", "opencode", name));
      databases.push(db);
      return db;
    },
    async agent(id, sessionId) {
      await json(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", `${id}.json`), {
        id, provider: "opencode", cwd: "/fixture", workspaceId: "w1", title: `${id} session`,
        createdAt: "2026-10-01T00:00:00Z", lastActivityAt: "2026-10-04T00:00:00Z", lastStatus: "idle",
        persistence: { sessionId, nativeHandle: sessionId },
      });
    },
    async close() {
      for (const clear of cleanups) clear();
      cleanups.clear();
      for (const db of databases) { try { db.close(); } catch {} }
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(root, { recursive: true, force: true });
    },
  };
  return f;
}

function v2(db, { parts = true } = {}) {
  db.exec(V2_SCHEMA + (parts ? V2_PARTS : ""));
  const api = {
    session(id) { db.prepare("INSERT INTO session_v2 VALUES (?, 'prj', 'slug', '/fixture', '2.1.0', ?, ?)").run(id, T, T); return api; },
    message(session, id, seq, type, data, updated = T + seq) {
      db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, session, type, seq, T + seq * 1000, updated, JSON.stringify({ time: { created: T + seq * 1000 }, ...data }));
      return api;
    },
    part(session, message, ordinal, type, data, updated = T) {
      // The row's `type` column is authoritative; the stored data may omit it.
      db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, ?, ?, ?)").run(message, session, ordinal, type, T, updated, JSON.stringify(data));
      return api;
    },
  };
  return api;
}

function v1(db) {
  db.exec(V1_SCHEMA);
  const api = {
    session(id) { db.prepare("INSERT INTO session VALUES (?, 'prj', 'slug', '/fixture', 'title', '1.4.0', ?, ?)").run(id, T, T); return api; },
    message(session, id, at, role) {
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, session, T + at, T + at, JSON.stringify({ role, time: { created: T + at } }));
      return api;
    },
    part(session, message, id, data) {
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(id, message, session, T, T, JSON.stringify(data));
      return api;
    },
  };
  return api;
}

const records = async (path) => (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
const said = async (path) => (await records(path)).map((record) => `${record.role}: ${record.text}`);

test("current OpenCode sessions export the prompt, then the assistant's parts in order followed by inline content", async () => {
  const f = await fixture();
  try {
    const db = f.database();
    v2(db)
      .session("ses_current")
      .message("ses_current", "msg_1", 1, "user", { text: "<script> tags break the preview" })
      .message("ses_current", "msg_2", 2, "synthetic", { text: "injected context nobody typed" })
      .message("ses_current", "msg_3", 3, "assistant", { agent: "build", model: { id: "m", providerID: "p" }, content: [{ type: "text", text: "inline tail written by an older build" }] })
      .part("ses_current", "msg_3", 1, "tool", { id: "call_1", name: "bash", state: { status: "completed", input: { command: "npm test" }, content: [{ type: "text", text: "PASS preview.test.ts" }] }, time: { created: T } })
      .part("ses_current", "msg_3", 0, "text", { text: "Escaping the tag first." })
      .part("ses_current", "msg_3", 2, "reasoning", { text: "private reasoning" })
      .part("ses_current", "msg_3", 3, "text", { text: "Escaped and tested." })
      .message("ses_current", "msg_4", 4, "shell", { shellID: "sh_1", command: "git status", status: "completed" });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    const path = await resolveOpencodeTranscript("ses_current");
    assert.ok(path?.startsWith(f.cacheDir), "the export lives in the plugin's own data directory");
    assert.deepEqual(await said(path), [
      "user: <script> tags break the preview",
      "assistant: Escaping the tag first.",
      'tool: bash {"command":"npm test"}',
      "tool: PASS preview.test.ts",
      "assistant: Escaped and tested.\ninline tail written by an older build",
      'tool: shell {"command":"git status"}',
    ]);
    assert.equal((await records(path))[0].timestamp, new Date(T + 1000).toISOString());
  } finally { await f.close(); }
});

test("OpenCode builds from before session_part keep assistant content inline", async () => {
  const f = await fixture();
  try {
    v2(f.database(), { parts: false })
      .session("ses_inline")
      .message("ses_inline", "msg_1", 1, "user", { text: "rename the flag" })
      .message("ses_inline", "msg_2", 2, "assistant", { content: [{ type: "text", text: "Renamed it." }, { type: "tool", name: "edit", state: { status: "error", input: { file: "a.ts" }, error: { message: "denied" } } }] });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_inline")), ["user: rename the flag", "assistant: Renamed it.", 'tool: edit {"file":"a.ts"}']);
  } finally { await f.close(); }
});

test("legacy OpenCode sessions export from message and part rows", async () => {
  const f = await fixture();
  try {
    v1(f.database())
      .session("ses_legacy")
      .message("ses_legacy", "msg_b", 2000, "assistant")
      .message("ses_legacy", "msg_a", 1000, "user")
      .part("ses_legacy", "msg_a", "prt_1", { type: "text", text: "find the slow query" })
      .part("ses_legacy", "msg_a", "prt_2", { type: "text", text: "synthetic file listing", synthetic: true })
      .part("ses_legacy", "msg_a", "prt_3", { type: "text", text: "ignored note", ignored: true })
      .part("ses_legacy", "msg_b", "prt_5", { type: "tool", callID: "c1", tool: "grep", state: { status: "completed", input: { pattern: "SELECT" }, output: "db.ts:12 SELECT *", title: "grep", metadata: {}, time: { start: T, end: T } } })
      .part("ses_legacy", "msg_b", "prt_4", { type: "step-start" })
      .part("ses_legacy", "msg_b", "prt_6", { type: "text", text: "The query lacks an index." });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    const path = await resolveOpencodeTranscript("ses_legacy");
    assert.deepEqual(await said(path), ["user: find the slow query", 'tool: grep {"pattern":"SELECT"}', "tool: db.ts:12 SELECT *", "assistant: The query lacks an index."]);
    assert.equal(await resolveOpencodeTranscript("ses_legacy"), path, "a second lookup keeps the legacy layout it found");
  } finally { await f.close(); }
});

test("legacy and current sessions are both found when one database has both layouts", async () => {
  const f = await fixture();
  try {
    const db = f.database();
    v2(db).session("ses_new").message("ses_new", "msg_n", 1, "user", { text: "current layout prompt" });
    v1(db).session("ses_old").session("ses_new").message("ses_old", "msg_o", 1, "user").part("ses_old", "msg_o", "prt_o", { type: "text", text: "legacy layout prompt" });
    db.prepare("INSERT INTO message VALUES ('msg_dup', 'ses_new', ?, ?, ?)").run(T, T, JSON.stringify({ role: "user" }));
    db.prepare("INSERT INTO part VALUES ('prt_dup', 'msg_dup', 'ses_new', ?, ?, ?)").run(T, T, JSON.stringify({ type: "text", text: "pre-import copy" }));
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_old")), ["user: legacy layout prompt"]);
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_new")), ["user: current layout prompt"], "an imported session reads from the current layout");
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_old")), ["user: legacy layout prompt"], "the cached location keeps its layout");
  } finally { await f.close(); }
});

test("a session moved from the legacy tables to the current ones is found again at once", async () => {
  const f = await fixture();
  try {
    const db = f.database();
    v1(db).session("ses_move").message("ses_move", "msg_1", 1, "user").part("ses_move", "msg_1", "prt_1", { type: "text", text: "before the import" });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_move")), ["user: before the import"]);
    db.exec("DELETE FROM part; DELETE FROM message; DELETE FROM session;");
    v2(db).session("ses_move").message("ses_move", "msg_1", 1, "user", { text: "after the import" });
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_move")), ["user: after the import"]);
  } finally { await f.close(); }
});

test("an export follows every change to the session, not only new messages", async () => {
  const f = await fixture();
  try {
    const db = f.database();
    const s = v2(db).session("ses_edit")
      .message("ses_edit", "msg_1", 1, "user", { text: "first draft" })
      .message("ses_edit", "msg_2", 2, "assistant", { content: [] })
      .part("ses_edit", "msg_2", 0, "text", { text: "streaming" });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    const path = await resolveOpencodeTranscript("ses_edit");
    assert.deepEqual(await said(path), ["user: first draft", "assistant: streaming"]);

    db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'msg_1'").run(JSON.stringify({ text: "final draft" }), T + 5000);
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_edit")), ["user: final draft", "assistant: streaming"], "an in-place edit with the same seq and count");

    db.prepare("UPDATE session_part SET data = ? WHERE message_id = 'msg_2'").run(JSON.stringify({ text: "streaming completed" }));
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_edit")), ["user: final draft", "assistant: streaming completed"], "a part that grew within the same millisecond");

    s.part("ses_edit", "msg_2", 1, "text", { text: "and a second part" });
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_edit")), ["user: final draft", "assistant: streaming completed\nand a second part"], "a new part on an old message");

    // OpenCode can replace a row without advancing its timestamps: same length, same time_updated.
    db.prepare("UPDATE session_message SET data = ? WHERE id = 'msg_1'").run(JSON.stringify({ text: "FINAL draft" }));
    assert.deepEqual((await said(await resolveOpencodeTranscript("ses_edit")))[0], "user: FINAL draft", "a same-length message replacement");
    db.prepare("UPDATE session_part SET data = ? WHERE ordinal = 1").run(JSON.stringify({ text: "AND a second part" }));
    assert.deepEqual((await said(await resolveOpencodeTranscript("ses_edit")))[1], "assistant: streaming completed\nAND a second part", "a same-length part replacement");
    db.prepare("UPDATE session_part SET type = 'reasoning' WHERE ordinal = 1").run();
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_edit")), ["user: FINAL draft", "assistant: streaming completed"], "a part whose type column changed");
    db.prepare("UPDATE session_part SET type = 'text' WHERE ordinal = 1").run();
    assert.deepEqual((await said(await resolveOpencodeTranscript("ses_edit")))[1], "assistant: streaming completed\nAND a second part");

    db.exec("DELETE FROM session_part WHERE ordinal = 0");
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_edit")), ["user: FINAL draft", "assistant: AND a second part"], "a deleted part");

    db.exec("DELETE FROM session_part; DELETE FROM session_message;");
    s.message("ses_edit", "msg_9", 1, "user", { text: "after a reset" });
    assert.deepEqual(await said(await resolveOpencodeTranscript("ses_edit")), ["user: after a reset"], "a reset that leaves the same count and seq");

    db.exec("DELETE FROM session_v2");
    assert.equal(await resolveOpencodeTranscript("ses_edit"), null, "a deleted session has no transcript");
  } finally { await f.close(); }
});

test("unchanged OpenCode lookups skip row scans, but WAL edits and missing exports refresh", async () => {
  const f = await fixture();
  const prepare = DatabaseSync.prototype.prepare;
  let scans = 0;
  try {
    const db = f.database();
    db.exec("PRAGMA journal_mode=WAL");
    v2(db).session("ses_wal").message("ses_wal", "msg_1", 1, "user", { text: "draft" });
    const { resolveOpencodeTranscript, clearOpencodeCaches } = await load("server/opencode.ts");
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql.includes("FROM session_message")) scans++;
      return prepare.call(this, sql);
    };
    const resolve = () => resolveOpencodeTranscript("ses_wal");
    const path = await resolve();
    assert.ok(scans > 0);
    scans = 0;
    assert.equal(await resolve(), path);
    assert.equal(scans, 0);
    db.prepare("UPDATE session_message SET data = ?").run(JSON.stringify({ text: "ready" }));
    assert.deepEqual(await said(await resolve()), ["user: ready"]);
    assert.ok(scans > 0);
    await rm(path);
    assert.deepEqual(await said(await resolve()), ["user: ready"]);
    clearOpencodeCaches();
    scans = 0;
    assert.equal(await resolve(), path);
    assert.ok(scans > 0, "a fresh connection cannot reuse an old data_version");

    const pending = resolve();
    clearOpencodeCaches();
    await pending;
    scans = 0;
    assert.equal(await resolve(), path);
    assert.ok(scans > 0, "a lookup in progress at cleanup cannot repopulate the watch");
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    await f.close();
  }
});

test("availability checks provider-switch history without reading or exporting message rows", async () => {
  const f = await fixture();
  const prepare = DatabaseSync.prototype.prepare;
  let clear, scans = 0;
  try {
    v2(f.database()).session("ses_current").message("ses_current", "msg_1", 1, "user", { text: "current prompt" })
      .session("ses_previous").message("ses_previous", "msg_2", 1, "user", { text: "previous prompt" });
    const transcripts = await load("server/transcripts.ts");
    clear = transcripts.clearTranscriptCaches;
    DatabaseSync.prototype.prepare = function(sql) {
      if (/FROM session_(message|part)/.test(sql)) scans++;
      return prepare.call(this, sql);
    };
    const record = { id: "switched", provider: "opencode", cwd: "/fixture", persistence: { sessionId: "ses_current" } };
    // The half before the switch, as the search index remembers it.
    const earlier = join(f.cacheDir, "..", "earlier.jsonl");
    await json(earlier, { type: "user" });
    transcripts.setIndexedFiles([{ agentId: "switched", path: earlier, kind: "main", provider: "claude" }]);
    assert.deepEqual(await transcripts.transcriptAvailability(record), { searchable: true, fileCount: 2 });
    assert.equal(scans, 0, "availability never scans transcript content");
    await assert.rejects(stat(f.cacheDir));
    const { files } = await transcripts.resolveTranscripts(record);
    assert.equal(files.length, 2);
    assert.ok(scans > 0, "a content consumer exports the current session");
    assert.deepEqual(await said(files[0].path), ["user: current prompt"]);
    assert.deepEqual([files[1].path, files[1].provider], [earlier, "claude"]);
  } finally { DatabaseSync.prototype.prepare = prepare; clear?.(); await f.close(); }
});

test("database replacement and session deletion invalidate a verified export", { skip: process.platform === "win32" && "Windows cannot replace an open SQLite file" }, async () => {
  const f = await fixture();
  try {
    const before = f.database();
    v2(before).session("ses_replace").message("ses_replace", "msg_1", 1, "user", { text: "before replacement" });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    const resolve = () => resolveOpencodeTranscript("ses_replace");
    assert.deepEqual(await said(await resolve()), ["user: before replacement"]);
    const replacement = f.database("replacement.db");
    v2(replacement).session("ses_replace").message("ses_replace", "msg_1", 1, "user", { text: "after replacement" });
    replacement.close(); before.close();
    await rename(join(f.root, "data/opencode/replacement.db"), join(f.root, "data/opencode/opencode.db"));
    assert.deepEqual(await said(await resolve()), ["user: after replacement"]);
    f.database().exec("DELETE FROM session_v2");
    assert.equal(await resolve(), null, "a cached fingerprint cannot keep a deleted session searchable");
  } finally { await f.close(); }
});

test("an unavailable data_version falls back to row verification", async () => {
  const f = await fixture();
  const prepare = DatabaseSync.prototype.prepare;
  try {
    const db = f.database();
    v2(db).session("ses_fallback").message("ses_fallback", "msg_1", 1, "user", { text: "draft" });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql === "PRAGMA data_version") throw new Error("Synthetic unavailable version probe");
      return prepare.call(this, sql);
    };
    const resolve = () => resolveOpencodeTranscript("ses_fallback");
    assert.deepEqual(await said(await resolve()), ["user: draft"]);
    db.prepare("UPDATE session_message SET data = ?").run(JSON.stringify({ text: "ready" }));
    assert.deepEqual(await said(await resolve()), ["user: ready"]);
  } finally { DatabaseSync.prototype.prepare = prepare; await f.close(); }
});

test("a change to nothing searchable keeps the export file as it was", async () => {
  const f = await fixture();
  try {
    const db = f.database();
    v2(db).session("ses_same").message("ses_same", "msg_1", 1, "assistant", { content: [{ type: "text", text: "done" }], tokens: { input: 1 } });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    const path = await resolveOpencodeTranscript("ses_same");
    const before = await stat(path);
    await delay(20);
    db.prepare("UPDATE session_message SET data = ?, time_updated = ?").run(JSON.stringify({ content: [{ type: "text", text: "done" }], tokens: { input: 1234 } }), T + 9000);
    assert.equal(await resolveOpencodeTranscript("ses_same"), path);
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs, "the index sees no change to re-read");
  } finally { await f.close(); }
});

test("concurrent lookups of one session share an export and leave no temporary files", async () => {
  const f = await fixture();
  try {
    const s = v2(f.database()).session("ses_busy");
    for (let seq = 1; seq <= 200; seq++) s.message("ses_busy", `msg_${String(seq).padStart(4, "0")}`, seq, "user", { text: `prompt ${seq} ${"x".repeat(200)}` });
    const { resolveOpencodeTranscript, clearOpencodeCaches } = await load("server/opencode.ts");
    const first = await Promise.all(Array.from({ length: 12 }, () => resolveOpencodeTranscript("ses_busy")));
    assert.equal(new Set(first).size, 1);
    // Separate exports (as from two module instances) still write through their own temporary files.
    const other = await load("server/opencode.ts");
    await rm(f.cacheDir, { recursive: true, force: true });
    clearOpencodeCaches();
    const raced = await Promise.all([resolveOpencodeTranscript("ses_busy"), other.resolveOpencodeTranscript("ses_busy"), resolveOpencodeTranscript("ses_busy")]);
    assert.equal(new Set(raced).size, 1);
    assert.equal((await records(raced[0])).length, 200, "the export is complete, not a mix of two writes");
    assert.deepEqual((await readdir(f.cacheDir)).sort(), ["ses_busy.jsonl", "ses_busy.jsonl.meta"]);
  } finally { await f.close(); }
});

test("session ids that are not plain identifiers never become file paths", async () => {
  const f = await fixture();
  try {
    const db = f.database();
    v2(db);
    for (const id of ["../escape", "a/b", "..", "ses_ok\n", ""]) {
      db.prepare("INSERT OR IGNORE INTO session_v2 VALUES (?, 'prj', 'slug', '/fixture', '2.1.0', ?, ?)").run(id, T, T);
    }
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    for (const id of ["../escape", "a/b", "..", "ses_ok\n", "", null]) assert.equal(await resolveOpencodeTranscript(id), null, JSON.stringify(id));
    await assert.rejects(stat(join(f.root, "paseo", "plugin-data", "agents-history", "escape.jsonl")));
    await assert.rejects(stat(f.cacheDir), "nothing was written");
  } finally { await f.close(); }
});

test("long messages are exported whole", async () => {
  const f = await fixture();
  try {
    v2(f.database()).session("ses_long")
      .message("ses_long", "msg_1", 1, "assistant", { content: [{ type: "tool", name: "read", state: { status: "completed", input: { file: "big.log" }, content: [{ type: "text", text: "y".repeat(3 * 1024 * 1024) }] } }] });
    const { resolveOpencodeTranscript } = await load("server/opencode.ts");
    const exported = await records(await resolveOpencodeTranscript("ses_long"));
    assert.equal(exported[1].text, "y".repeat(3 * 1024 * 1024), "no text is cut; lines past the parse cap are left to the search pipeline's guards");
  } finally { await f.close(); }
});

test("search, previews and the index read OpenCode sessions, and a late in-place edit leaves no old text indexed", async () => {
  const f = await fixture();
  process.env.PASEO_AGENTS_HISTORY_DB = join(f.root, "index", "search.sqlite");
  let cleanup;
  try {
    const db = f.database();
    v2(db).session("ses_e2e")
      // Over 512 bytes, so the head of the export does not change with the later edit.
      .message("ses_e2e", "msg_1", 1, "user", { text: `<b>bold</b> labels in the invoice header. ${"Context sentence. ".repeat(40)}` })
      .message("ses_e2e", "msg_2", 2, "assistant", { content: [] })
      .part("ses_e2e", "msg_2", 0, "text", { text: "The zebra renderer drops the label." });
    await f.agent("oc-1", "ses_e2e");

    const start = async () => {
      const handlers = new Map();
      const server = await load("index.server.ts");
      cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
        read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }),
        subscribe() { return () => {}; },
      }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
      return async (name, input) => { const { contract, callback } = handlers.get(name); return contract.output.parse(await callback(contract.input.parse(input), { paseo: fakeDaemon() })); };
    };
    const synced = async (invoke) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const status = await invoke("agents-history.index-status", {});
        if (status.lastRunAt && status.state === "idle" && !status.stale) return status;
        await delay(50);
      }
      throw new Error("the index did not settle");
    };
    const ranked = async (invoke, query) => {
      const result = await invoke("agents-history.search", { query, mode: "ranked", agentIds: ["oc-1"] });
      return { mode: result.mode, agents: result.matches.map((match) => match.agentId), snippets: result.matches.flatMap((match) => match.snippets) };
    };

    let invoke = await start();
    const census = await invoke("agents-history.list", {});
    assert.equal(census.agents.find((agent) => agent.id === "oc-1").transcript.searchable, true);
    await assert.rejects(stat(f.cacheDir), "listing does not export the database");
    const literal = await invoke("agents-history.search", { query: "zebra renderer", mode: "regex", agentIds: ["oc-1"] });
    assert.deepEqual(literal.matches.map((match) => match.agentId), ["oc-1"]);
    const snippet = literal.matches[0].snippets[0];
    assert.equal(snippet.role, "assistant");
    const preview = await invoke("transcript-search.excerpt", { agentId: "oc-1", lineNumber: snippet.lineNumber, radius: 2, query: "zebra" });
    assert.deepEqual(preview.messages.map((message) => message.role), ["user", "assistant"]);
    assert.ok(preview.messages[0].text.startsWith("<b>bold</b>"), "a prompt that starts with a tag is kept");

    await invoke("agents-history.search", { query: "zebra", mode: "ranked", agentIds: ["oc-1"] });
    await synced(invoke);
    assert.deepEqual(await ranked(invoke, "zebra"), { mode: "ranked", agents: ["oc-1"], snippets: (await ranked(invoke, "zebra")).snippets });
    const tagged = await ranked(invoke, "bold");
    assert.deepEqual([tagged.agents, tagged.snippets[0]?.role], [["oc-1"], "user"], "the indexed prompt includes text that starts with a tag");
    await cleanup();
    cleanup = undefined;

    // The assistant finishes its message in place: same seq, same count, a longer file.
    db.prepare("UPDATE session_part SET data = ?, time_updated = ?").run(JSON.stringify({ text: "The giraffe layout now keeps every label in the invoice header." }), T + 60_000);
    invoke = await start();
    await ranked(invoke, "giraffe"); // a ranked search on a stale index asks for a sync
    await synced(invoke);
    assert.deepEqual((await ranked(invoke, "giraffe")).agents, ["oc-1"]);
    assert.deepEqual((await ranked(invoke, "zebra")).agents, [], "the replaced text is gone from the index");
    const regrep = await invoke("agents-history.search", { query: "zebra", mode: "regex", agentIds: ["oc-1"] });
    assert.deepEqual(regrep.matches, []);

    // Within one running server too: a database commit invalidates OpenCode fingerprints immediately.
    db.prepare("UPDATE session_part SET data = ?").run(JSON.stringify({ text: "The okapi layout replaced it." }));
    const fresh = await invoke("agents-history.search", { query: "okapi", mode: "regex", agentIds: ["oc-1"] });
    assert.deepEqual(fresh.matches.map((match) => match.agentId), ["oc-1"], "a literal search sees the change at once");
    const read = await invoke("transcript-search.excerpt", { agentId: "oc-1", lineNumber: fresh.matches[0].snippets[0].lineNumber, radius: 0 });
    assert.equal(read.messages[0].text, "The okapi layout replaced it.");
  } finally {
    await cleanup?.();
    await f.close();
  }
});
