import { createHash, randomBytes } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { paseoHome } from "./paseo-home";

/**
 * OpenCode keeps its sessions in a SQLite database under its data directory
 * (`~/.local/share/opencode/opencode.db` by default) instead of one transcript file per session,
 * so there is nothing for `grep` or the indexer to read. This module exports one session to a
 * JSONL file under the plugin's own data directory, in the record shape `classifyOpencode` reads,
 * and keeps that file in step with the database.
 *
 * Two storage layouts are read, both from OpenCode's own source:
 * - Current (`session_v2`): one `session_message` row per message, ordered by `seq`. An
 *   assistant's content lives in `session_part` rows (ordered by `ordinal`, the row's `type`
 *   column authoritative), followed by any content still inline in the message's `data.content`.
 *   Builds before `session_part` existed keep it all inline.
 * - Legacy (`session`): `message` rows whose JSON names the `role`, ordered by creation time, and
 *   `part` rows (text, reasoning, tool, ...) ordered by id. What the user typed is the message's
 *   text parts that are neither synthetic nor ignored.
 * Reasoning, system and synthetic messages, compaction summaries and file attachments are not
 * exported: nobody typed or read them as part of the conversation.
 *
 * Freshness: every resolution hashes the session's rows as stored (each message and part row's
 * key, order and raw `data`, streamed one row at a time) and compares that with the hash the export
 * was made from. Any insert, delete, reset or in-place replacement changes it, whatever happens to
 * the row's timestamps. The export is then rebuilt, and the file is only replaced when the exported
 * text differs, so the indexer re-reads it only when something searchable changed.
 *
 * Nothing is cut: every exported message keeps its whole text. A line too long to parse is left to
 * the search pipeline's existing guards (grep still matches it; excerpts and the index skip it).
 *
 * The database is opened read-only; the plugin writes only to its own directory.
 */

/** Bumped when the exported record shape changes, so every export is rebuilt once. */
const EXPORT_FORMAT = 2;
const LOCATION_TTL_MS = 30_000;
/** A session that is not found is looked for again after this long. */
const MISS_TTL_MS = 5_000;
const BUSY_TIMEOUT_MS = 2_000;
/** Exported lines are written in pieces about this large. */
const WRITE_CHUNK_BYTES = 256 * 1024;
/** Session ids are used as file names, so only plain identifiers are accepted. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;

type Layout = "v2" | "v1";

interface SessionLocation {
  path: string;
  layout: Layout;
}

interface CachedLocation {
  at: number;
  value: SessionLocation | null;
}

type Role = "user" | "assistant" | "tool";

interface ExportRecord {
  role: Role;
  text: string;
  timestamp?: string;
}

interface ExportMeta {
  format: number;
  fingerprint: string;
  contentHash: string;
}

const locations = new Map<string, CachedLocation>();
const inflight = new Map<string, Promise<string | null>>();

export function opencodeDataDir(): string {
  const base =
    process.env.OPENCODE_DATA_DIR ??
    (process.env.XDG_DATA_HOME && isAbsolute(process.env.XDG_DATA_HOME)
      ? process.env.XDG_DATA_HOME
      : join(homedir(), ".local/share"));
  return join(base, "opencode");
}

export function opencodeCacheDirectory(): string {
  return join(paseoHome(), "plugin-data", "agents-history", "opencode-cache");
}

/** OpenCode's databases: `opencode.db`, a channel's `opencode-<channel>.db`, or `$OPENCODE_DB`. */
async function listDatabases(): Promise<string[]> {
  const directory = opencodeDataDir();
  const named = process.env.OPENCODE_DB;
  if (named && named !== ":memory:") return [isAbsolute(named) ? named : join(directory, named)];
  try {
    const names = (await readdir(directory)).filter((name) => /^opencode.*\.db$/.test(name));
    // The released client's database first.
    names.sort((a, b) => (a === "opencode.db" ? -1 : b === "opencode.db" ? 1 : a.localeCompare(b)));
    return names.map((name) => join(directory, name));
  } catch {
    return [];
  }
}

function openReadOnly(path: string): DatabaseSync | null {
  try {
    const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== "function") return null;
    const sqlite = getBuiltin.call(process, "node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite || typeof sqlite.DatabaseSync !== "function") return null;
    return new sqlite.DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  } catch {
    return null;
  }
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Already closed or unusable.
  }
}

function tablesOf(db: DatabaseSync): Set<string> {
  const names = new Set<string>();
  try {
    for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
      names.add(row.name);
    }
  } catch {
    // An unreadable or foreign database is skipped.
  }
  return names;
}

/** Which layout holds this session in an open database, the current one first. */
function layoutOf(db: DatabaseSync, sessionId: string): Layout | null {
  const tables = tablesOf(db);
  const has = (table: string) => {
    try {
      return db.prepare(`SELECT 1 FROM ${table} WHERE id = ? LIMIT 1`).get(sessionId) !== undefined;
    } catch {
      return false;
    }
  };
  if (tables.has("session_v2") && tables.has("session_message") && has("session_v2")) return "v2";
  if (tables.has("session") && tables.has("message") && tables.has("part") && has("session")) return "v1";
  return null;
}

async function locateSession(sessionId: string, fresh: boolean): Promise<SessionLocation | null> {
  const cached = locations.get(sessionId);
  if (!fresh && cached && Date.now() - cached.at < (cached.value ? LOCATION_TTL_MS : MISS_TTL_MS)) return cached.value;
  let found: SessionLocation | null = null;
  for (const path of await listDatabases()) {
    const db = openReadOnly(path);
    if (!db) continue;
    try {
      const layout = layoutOf(db, sessionId);
      if (layout) found = { path, layout };
    } finally {
      closeQuietly(db);
    }
    if (found) break;
  }
  locations.set(sessionId, { at: Date.now(), value: found });
  return found;
}

/** Rows one at a time where this Node supports it, so a large session is never held twice. */
function* rows<T>(statement: StatementSync, ...params: Array<string | number>): Generator<T> {
  const iterate = (statement as { iterate?: (...args: unknown[]) => Iterable<unknown> }).iterate;
  if (typeof iterate === "function") {
    for (const row of iterate.apply(statement, params)) yield row as T;
    return;
  }
  for (const row of statement.all(...params)) yield row as T;
}

// --- Fingerprint -------------------------------------------------------------------------------

/**
 * Hashes every message and part row of the session as stored: key, order, type and raw `data`.
 * Timestamps are not relied on; OpenCode can replace a row without advancing them. Throws when the
 * tables cannot be read, and returns null when the session no longer has its session row.
 */
function fingerprint(db: DatabaseSync, location: SessionLocation, sessionId: string): string | null {
  const hash = createHash("sha1").update(`${EXPORT_FORMAT} ${location.layout} ${location.path}\n`);
  const add = (sql: string) => {
    let count = 0;
    for (const row of rows<Record<string, unknown>>(db.prepare(sql), sessionId)) {
      // Length-prefixed fields, so no two different rows hash the same.
      for (const value of Object.values(row)) {
        const text = String(value ?? "");
        hash.update(`${text.length}:`).update(text);
      }
      hash.update("\n");
      count += 1;
    }
    hash.update(`#${count}\n`);
  };
  if (location.layout === "v2") {
    if (db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(sessionId) === undefined) return null;
    add("SELECT id, seq, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq, id");
    if (tablesOf(db).has("session_part")) {
      add(
        "SELECT message_id, ordinal, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal",
      );
    }
  } else {
    if (db.prepare("SELECT 1 FROM session WHERE id = ?").get(sessionId) === undefined) return null;
    add("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id");
    add("SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY id");
  }
  return hash.digest("hex");
}

// --- Record extraction -------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isoTime(ms: unknown): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  try {
    return new Date(ms).toISOString();
  } catch {
    return undefined;
  }
}

/** Joins the text of a tool result: a string, or an array of `{ type: "text", text }` items. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") parts.push(item);
    else if (isRecord(item) && typeof item["text"] === "string") parts.push(item["text"]);
  }
  return parts.join("\n");
}

function toolCall(name: string, input: unknown): string {
  let args = "";
  try {
    args = typeof input === "string" ? input : (JSON.stringify(input) ?? "");
  } catch {
    args = "";
  }
  return args.trim() && args !== "{}" ? `${name} ${args}` : "";
}

/** Assistant content parts, in order, to records: spoken text, then each tool call and its result. */
function assistantRecords(parts: Iterable<Record<string, unknown>>, layout: Layout, timestamp?: string): ExportRecord[] {
  const out: ExportRecord[] = [];
  const spoken: string[] = [];
  const stamp = timestamp ? { timestamp } : {};
  const flush = () => {
    if (spoken.length === 0) return;
    out.push({ role: "assistant", text: spoken.join("\n"), ...stamp });
    spoken.length = 0;
  };
  for (const part of parts) {
    const type = part["type"];
    if (type === "text") {
      if (layout === "v1" && (part["synthetic"] === true || part["ignored"] === true)) continue;
      const text = textOf(part["text"]).trim();
      if (text) spoken.push(text);
      continue;
    }
    if (type !== "tool") continue;
    flush();
    const state = isRecord(part["state"]) ? part["state"] : {};
    const name = textOf(layout === "v2" ? part["name"] : part["tool"]) || "tool";
    const call = toolCall(name, state["input"]);
    if (call) out.push({ role: "tool", text: call, ...stamp });
    const result = layout === "v2" ? contentText(state["content"]) : textOf(state["output"]) || textOf(state["error"]);
    if (result.trim()) out.push({ role: "tool", text: result, ...stamp });
  }
  flush();
  return out;
}

function* exportV2(db: DatabaseSync, sessionId: string): Generator<ExportRecord> {
  const partsOf = tablesOf(db).has("session_part")
    ? db.prepare("SELECT type, data FROM session_part WHERE message_id = ? ORDER BY ordinal")
    : null;
  const messages = db.prepare(
    "SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq, id",
  );
  for (const row of rows<{ id: string; type: string; time_created: number; data: string }>(messages, sessionId)) {
    const data = parseJson(row.data);
    if (!data) continue;
    const timestamp = isoTime(row.time_created);
    if (row.type === "user") {
      // The prompt as typed; injected context is stored as separate synthetic or system messages.
      const text = textOf(data["text"]).trim();
      if (text) yield { role: "user", text, ...(timestamp ? { timestamp } : {}) };
      continue;
    }
    if (row.type === "shell") {
      const call = toolCall("shell", { command: textOf(data["command"]) });
      if (textOf(data["command"]).trim() && call) yield { role: "tool", text: call, ...(timestamp ? { timestamp } : {}) };
      continue;
    }
    if (row.type !== "assistant") continue;
    const parts: Record<string, unknown>[] = [];
    if (partsOf) {
      for (const part of rows<{ type: string; data: string }>(partsOf, row.id)) {
        const value = parseJson(part.data);
        if (value) parts.push({ ...value, type: part.type });
      }
    }
    const inline = data["content"];
    if (Array.isArray(inline)) for (const part of inline) if (isRecord(part)) parts.push(part);
    yield* assistantRecords(parts, "v2", timestamp);
  }
}

function* exportV1(db: DatabaseSync, sessionId: string): Generator<ExportRecord> {
  const partsOf = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY id");
  const messages = db.prepare("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id");
  for (const row of rows<{ id: string; time_created: number; data: string }>(messages, sessionId)) {
    const data = parseJson(row.data);
    if (!data) continue;
    const role = data["role"];
    if (role !== "user" && role !== "assistant") continue;
    const timestamp = isoTime(row.time_created);
    const parts: Record<string, unknown>[] = [];
    for (const part of rows<{ data: string }>(partsOf, row.id)) {
      const value = parseJson(part.data);
      if (value) parts.push(value);
    }
    if (role === "user") {
      const text = parts
        .filter((part) => part["type"] === "text" && part["synthetic"] !== true && part["ignored"] !== true)
        .map((part) => textOf(part["text"]).trim())
        .filter(Boolean)
        .join("\n");
      if (text) yield { role: "user", text, ...(timestamp ? { timestamp } : {}) };
      continue;
    }
    yield* assistantRecords(parts, "v1", timestamp);
  }
}

// --- Cache files -------------------------------------------------------------------------------

async function readMeta(path: string): Promise<ExportMeta | null> {
  try {
    const parsed = parseJson(await readFile(path, "utf8"));
    if (parsed && parsed["format"] === EXPORT_FORMAT && typeof parsed["fingerprint"] === "string" && typeof parsed["contentHash"] === "string") {
      return parsed as unknown as ExportMeta;
    }
  } catch {
    // No meta yet.
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** A temporary file name unique to this call, so concurrent writers never share one. */
function temporaryPath(path: string): string {
  return `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

async function writeAtomically(path: string, content: string): Promise<void> {
  const temporary = temporaryPath(path);
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

type ExportOutcome = { path: string } | { missing: true } | null;

async function exportSession(location: SessionLocation, sessionId: string): Promise<ExportOutcome> {
  const directory = opencodeCacheDirectory();
  const cachePath = join(directory, `${sessionId}.jsonl`);
  const metaPath = `${cachePath}.meta`;
  const db = openReadOnly(location.path);
  if (!db) return null;
  try {
    const current = fingerprint(db, location, sessionId);
    if (current === null) return { missing: true };
    const previous = await readMeta(metaPath);
    const cached = await exists(cachePath);
    if (previous?.fingerprint === current && cached) return { path: cachePath };

    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = temporaryPath(cachePath);
    let file: FileHandle | null = null;
    let kept = false;
    try {
      // Streamed to the temporary file one record at a time, hashing as it goes.
      file = await open(temporary, "w", 0o600);
      const hash = createHash("sha1");
      let pending: string[] = [];
      let pendingBytes = 0;
      const flush = async () => {
        if (pending.length === 0) return;
        const chunk = pending.join("");
        pending = [];
        pendingBytes = 0;
        hash.update(chunk);
        await (file as FileHandle).writeFile(chunk);
      };
      const records = location.layout === "v2" ? exportV2(db, sessionId) : exportV1(db, sessionId);
      for (const record of records) {
        const line = `${JSON.stringify({ provider: "opencode", ...record })}\n`;
        pending.push(line);
        pendingBytes += line.length;
        if (pendingBytes >= WRITE_CHUNK_BYTES) await flush();
      }
      await flush();
      await file.close();
      file = null;
      const contentHash = hash.digest("hex");
      // Unchanged text keeps the file (and its mtime), so the index has nothing to re-read.
      if (!cached || previous?.contentHash !== contentHash) {
        await rename(temporary, cachePath);
        kept = true;
      }
      await writeAtomically(metaPath, JSON.stringify({ format: EXPORT_FORMAT, fingerprint: current, contentHash }));
    } finally {
      await file?.close().catch(() => {});
      if (!kept) await unlink(temporary).catch(() => {});
    }
    return { path: cachePath };
  } catch (error) {
    console.warn(`[agents-history] could not export an OpenCode session: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    closeQuietly(db);
  }
}

async function resolveFresh(sessionId: string): Promise<string | null> {
  let location = await locateSession(sessionId, false);
  if (!location) return null;
  let outcome = await exportSession(location, sessionId);
  if (outcome && "missing" in outcome) {
    // The session moved (for example, imported from the legacy tables) or was deleted.
    location = await locateSession(sessionId, true);
    outcome = location ? await exportSession(location, sessionId) : null;
  }
  return outcome && "path" in outcome ? outcome.path : null;
}

/**
 * Resolves an OpenCode session to its exported transcript, refreshing the export when the session
 * changed. Returns null for an unknown session or an id that is not a plain identifier. Calls for
 * the same session share one export.
 */
export function resolveOpencodeTranscript(sessionId: string | null | undefined): Promise<string | null> {
  if (!sessionId || !SAFE_ID.test(sessionId)) return Promise.resolve(null);
  const running = inflight.get(sessionId);
  if (running) return running;
  const promise = resolveFresh(sessionId).finally(() => inflight.delete(sessionId));
  inflight.set(sessionId, promise);
  return promise;
}

/** Forgets cached session locations. */
export function clearOpencodeCaches(): void {
  locations.clear();
}
