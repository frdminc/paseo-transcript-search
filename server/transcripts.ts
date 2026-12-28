import { createReadStream, type Dirent } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { paseoHome } from "./paseo-home";
import type { TranscriptReason } from "../shared/contracts";
import type { AgentRecord } from "./census";
import { opencodeTranscriptKey, resolveOpencodeTranscript, clearOpencodeCaches } from "./opencode";
import { PARSE_CAP } from "./snippets";

/**
 * Finds the conversation files a provider keeps on disk for an agent: the session the chat is on
 * now and, once the search index has read them, the files from before it switched provider.
 * Each file is tagged with the provider that wrote it, because a switched chat mixes formats.
 *
 * - Claude Code: `<config>/projects/<encoded cwd>/<sessionId>.jsonl`, plus the subagent files
 *   under `<sessionId>/subagents/`. The encoding is ported from the daemon verbatim, with a
 *   session-id index over every project directory as the fallback when the cwd is gone or was
 *   encoded differently.
 * - Codex: `<codex home>/sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl`, moved to
 *   `archived_sessions/` when Paseo archives the agent. Found through a cached index keyed by
 *   thread id.
 * - OpenCode: sessions live in a shared SQLite database under the OpenCode data directory;
 *   each session is exported to a JSONL cache under the plugin's data directory (see
 *   `opencode.ts`) so the same file pipeline applies. Never cached here: every resolution
 *   checks that the export still matches the database.
 * - Antigravity: `<antigravity home>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
 *   (`transcript_full.jsonl` when the compact one is missing). A subagent is a conversation of its
 *   own, found through the ids the spawning transcript records.
 * - OMP, Pi, and anything else whose native handle is an absolute path to an existing file.
 * - ACP providers (Cursor, Kilo, Copilot, ...) keep no transcript on disk.
 */

export interface TranscriptFile {
  path: string;
  /** The provider that wrote this file, which decides how its lines parse. */
  provider: string;
  kind: "main" | "subagent";
  /**
   * The file is rewritten in place rather than appended to (an export made by this plugin), so
   * the indexer re-reads it whole whenever it changed.
   */
  rewritten?: boolean;
}

export interface TranscriptResolution {
  files: TranscriptFile[];
  reason?: TranscriptReason;
}

/** One provider session's files, before they are tagged with the provider that wrote them. */
interface SessionResolution {
  files: Omit<TranscriptFile, "provider">[];
  reason?: TranscriptReason;
}

const RESOLUTION_TTL_MS = 30_000;
const CLAUDE_INDEX_TTL_MS = 60_000;
const ROLLOUT_INDEX_TTL_MS = 30_000;
/** A lookup miss rebuilds the rollout index at most this often. */
const ROLLOUT_MISS_REBUILD_MS = 5_000;
const PROJECT_DIR_LENGTH_CAP = 200;
const ROLLOUT_FILE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;

interface CachedResolution {
  key: string;
  resolvedAt: number;
  value: SessionResolution;
}

const resolutions = new Map<string, CachedResolution>();

interface FileIndex {
  builtAt: number;
  byId: Map<string, string[]>;
}

let claudeIndex: Promise<FileIndex> | null = null;
let rolloutIndex: Promise<FileIndex> | null = null;

export function clearTranscriptCaches(): void {
  resolutions.clear();
  indexedFiles.clear();
  claudeIndex = null;
  rolloutIndex = null;
  antigravityScans.clear();
  clearOpencodeCaches();
}

export function claudeRoot(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

export function codexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function listDirectory(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function pushIndexed(index: Map<string, string[]>, id: string, path: string): void {
  const existing = index.get(id);
  if (existing) {
    if (!existing.includes(path)) existing.push(path);
  } else {
    index.set(id, [path]);
  }
}

// --- Claude Code -------------------------------------------------------------------------------

/** Verbatim port of the daemon's `project-dir.ts`, which mirrors the Claude Agent SDK. */
function encodeProjectDir(input: string): string {
  const replaced = input.replace(/[^a-zA-Z0-9]/g, "-");
  if (replaced.length <= PROJECT_DIR_LENGTH_CAP) return replaced;
  return `${replaced.slice(0, PROJECT_DIR_LENGTH_CAP)}-${hashSuffix(input)}`;
}

function hashSuffix(input: string): string {
  let hash = 0;
  for (let index = 0; index < input.length; index++) {
    hash = ((hash << 5) - hash + input.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function normalizeProjectPath(input: string): string {
  return process.platform === "darwin" ? input.normalize("NFC") : input;
}

async function claudeProjectDirCandidates(cwd: string): Promise<string[]> {
  const root = join(claudeRoot(), "projects");
  const candidates = new Set<string>();
  try {
    candidates.add(join(root, encodeProjectDir(normalizeProjectPath(await realpath(cwd)))));
  } catch {
    // The directory is gone (an archived worktree); fall through to the literal path.
  }
  candidates.add(join(root, encodeProjectDir(normalizeProjectPath(cwd))));
  return [...candidates];
}

async function buildClaudeIndex(): Promise<FileIndex> {
  const root = join(claudeRoot(), "projects");
  const byId = new Map<string, string[]>();
  for (const project of await listDirectory(root)) {
    if (!project.isDirectory()) continue;
    const directory = join(root, project.name);
    for (const entry of await listDirectory(directory)) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      pushIndexed(byId, entry.name.slice(0, -".jsonl".length), join(directory, entry.name));
    }
  }
  return { builtAt: Date.now(), byId };
}

async function lookupClaudeSession(sessionId: string): Promise<string[]> {
  let index = await (claudeIndex ??= buildClaudeIndex());
  if (Date.now() - index.builtAt > CLAUDE_INDEX_TTL_MS) {
    claudeIndex = buildClaudeIndex();
    index = await claudeIndex;
  }
  return index.byId.get(sessionId) ?? [];
}

/** Subagent transcripts nest under `subagents/` and `subagents/workflows/<id>/`. */
async function collectSubagentFiles(sessionDirectory: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [join(sessionDirectory, "subagents")];
  while (queue.length > 0) {
    const directory = queue.shift() as string;
    for (const entry of await listDirectory(directory)) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (entry.isFile() && /^agent-.*\.jsonl$/.test(entry.name)) files.push(path);
    }
  }
  return files.sort();
}

async function resolveClaude(record: AgentRecord): Promise<SessionResolution> {
  const sessionId = record.persistence?.sessionId ?? record.persistence?.nativeHandle ?? null;
  if (!sessionId) return { files: [], reason: "no-session" };
  let main: string | null = null;
  for (const directory of await claudeProjectDirCandidates(record.cwd)) {
    const candidate = join(directory, `${sessionId}.jsonl`);
    if (await isFile(candidate)) {
      main = candidate;
      break;
    }
  }
  if (!main) main = (await lookupClaudeSession(sessionId))[0] ?? null;
  if (!main) return { files: [], reason: "file-missing" };
  const files: SessionResolution["files"] = [{ path: main, kind: "main" }];
  const sessionDirectory = main.slice(0, -".jsonl".length);
  for (const path of await collectSubagentFiles(sessionDirectory)) {
    files.push({ path, kind: "subagent" });
  }
  return { files };
}

// --- Codex -----------------------------------------------------------------------------------

async function walkRollouts(root: string, byId: Map<string, string[]>): Promise<void> {
  const queue = [root];
  while (queue.length > 0) {
    const directory = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = await listDirectory(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") continue;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        queue.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const match = ROLLOUT_FILE.exec(entry.name);
      if (match?.[1]) pushIndexed(byId, match[1], path);
    }
  }
}

// Provider environment overrides apply to the Codex child process, not the plugin host.
// Read only on rollout index rebuilds and never log or retain the daemon configuration.
async function providerCodexHome(): Promise<string | null> {
  try {
    const config = JSON.parse((await readFile(join(paseoHome(), "config.json"), "utf8")).replace(/^\uFEFF/, ""));
    const home = config?.agents?.providers?.codex?.env?.CODEX_HOME;
    return typeof home === "string" && isAbsolute(home) ? resolve(home) : null;
  } catch {
    return null;
  }
}

async function buildRolloutIndex(): Promise<FileIndex> {
  const byId = new Map<string, string[]>();
  const provider = await providerCodexHome();
  const fallback = resolve(codexHome());
  for (const home of new Set(provider ? [provider, fallback] : [fallback])) {
    const local = new Map<string, string[]>();
    for (const area of ["sessions", "archived_sessions"]) {
      await walkRollouts(join(home, area), local);
    }
    // A migration may leave a copy of a thread in both homes. Keep the provider's copy.
    for (const [id, paths] of local) if (!byId.has(id)) byId.set(id, paths);
  }
  return { builtAt: Date.now(), byId };
}

async function lookupRollout(threadId: string): Promise<string[]> {
  let index = await (rolloutIndex ??= buildRolloutIndex());
  const age = Date.now() - index.builtAt;
  const stale = age > ROLLOUT_INDEX_TTL_MS;
  const miss = !index.byId.has(threadId) && age > ROLLOUT_MISS_REBUILD_MS;
  if (stale || miss) {
    rolloutIndex = buildRolloutIndex();
    index = await rolloutIndex;
  }
  return index.byId.get(threadId) ?? [];
}

async function resolveCodex(record: AgentRecord): Promise<SessionResolution> {
  const threadId = record.persistence?.nativeHandle ?? record.persistence?.sessionId ?? null;
  if (!threadId) return { files: [], reason: "no-session" };
  const paths = await lookupRollout(threadId);
  const files: SessionResolution["files"] = [];
  for (const path of paths) {
    if (await isFile(path)) files.push({ path, kind: "main" });
  }
  return files.length > 0 ? { files } : { files: [], reason: "file-missing" };
}

// --- OpenCode --------------------------------------------------------------------------------

/**
 * OpenCode keeps its sessions in a shared SQLite database, so the transcript
 * for one session is exported to a JSONL cache file first. The cache lives in
 * the plugin's own data directory; OpenCode's is only read.
 */
async function resolveOpencode(record: AgentRecord, listOnly = false): Promise<SessionResolution> {
  const sessionId = record.persistence?.sessionId ?? record.persistence?.nativeHandle ?? null;
  if (!sessionId) return { files: [], reason: "no-session" };
  const path = await (listOnly ? opencodeTranscriptKey(sessionId) : resolveOpencodeTranscript(sessionId));
  if (!path) return { files: [], reason: "file-missing" };
  return { files: [{ path, kind: "main", rewritten: true }] };
}

// --- Antigravity -----------------------------------------------------------------------------

/** A conversation id becomes a directory name, so nothing that could leave `brain/` is accepted. */
const ANTIGRAVITY_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const PLUGIN_HANDLE_PREFIX = "plugin:";
const SUBAGENT_SPAWNED = /Created the following subagents?:/;
const SUBAGENT_ID = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;
/** A conversation's log files, the preferred one first. */
const ANTIGRAVITY_LOGS: readonly string[] = ["transcript.jsonl", "transcript_full.jsonl"];

interface SubagentScan {
  size: number;
  mtimeMs: number;
  /** Bytes read up to the end of the last whole line. */
  offset: number;
  /** The latest planner turn called `invoke_subagent`, so its results may name new conversations. */
  spawning: boolean;
  ids: Set<string>;
}

const antigravityScans = new Map<string, SubagentScan>();

export function antigravityRoot(): string {
  return process.env.ANTIGRAVITY_CLI_HOME || join(homedir(), ".gemini", "antigravity-cli");
}

/** An explicit home is the only one searched; otherwise the older `antigravity` directory is too. */
function antigravityRoots(): string[] {
  if (process.env.ANTIGRAVITY_CLI_HOME) return [antigravityRoot()];
  return [antigravityRoot(), join(homedir(), ".gemini", "antigravity")];
}

/** The log a conversation is read from under one root, or null when it has none there. */
async function antigravityLog(root: string, id: string): Promise<string | null> {
  for (const name of ANTIGRAVITY_LOGS) {
    const path = join(root, "brain", id, ".system_generated", "logs", name);
    if (await isFile(path)) return path;
  }
  return null;
}

/**
 * Every Antigravity conversation uses the same log names, including previous sessions after a
 * provider switch. Prefix each with its conversation id; other providers keep their base names.
 */
export function transcriptFileName({ path }: Pick<TranscriptFile, "path" | "kind">): string {
  const name = basename(path);
  if (!ANTIGRAVITY_LOGS.includes(name)) return name;
  const [id, generated, logs] = path.split(/[\\/]/).slice(-4, -1);
  return id && generated === ".system_generated" && logs === "logs" ? `${id}/${name}` : name;
}

/**
 * The conversation id behind a persisted handle: plain, or wrapped by Paseo's Antigravity plugin as
 * `plugin:{"version":1,"data":{"sessionId":"…"}}` (`conversationId` in some records).
 */
function antigravitySessionId(handle: string | null | undefined): string | null {
  if (!handle) return null;
  let id: unknown = handle;
  const wrapped = handle.startsWith(PLUGIN_HANDLE_PREFIX);
  if (wrapped || handle.startsWith("{")) {
    try {
      const parsed = JSON.parse(wrapped ? handle.slice(PLUGIN_HANDLE_PREFIX.length) : handle) as Record<string, unknown> | null;
      const data = (parsed?.["data"] ?? parsed) as Record<string, unknown> | null;
      id = data?.["sessionId"] ?? data?.["conversationId"];
    } catch {
      return null;
    }
  }
  return typeof id === "string" && ANTIGRAVITY_SESSION_ID.test(id) ? id : null;
}

/**
 * Only the result of an `invoke_subagent` call counts. Conversation ids also turn up in command
 * output and in files an agent read, and those belong to sessions that are not its subagents.
 */
function noteSubagents(line: string, scan: SubagentScan): void {
  // Only the record's own type and calls count: any line may quote either name.
  const planner = line.includes('"PLANNER_RESPONSE"');
  if (!planner && (!scan.spawning || !line.includes("conversationId"))) return;
  let record: { type?: unknown; content?: unknown; tool_calls?: unknown } | null;
  try {
    record = JSON.parse(line) as typeof record;
  } catch {
    return;
  }
  if (record?.type === "PLANNER_RESPONSE") {
    scan.spawning = Array.isArray(record.tool_calls) && record.tool_calls.some(
      (call: unknown) => typeof call === "object" && call !== null && (call as { name?: unknown }).name === "invoke_subagent",
    );
    return;
  }
  const content = record?.content;
  if (!scan.spawning || record?.type === "USER_INPUT" || typeof content !== "string" || !SUBAGENT_SPAWNED.test(content)) return;
  for (const match of content.matchAll(SUBAGENT_ID)) scan.ids.add((match[1] as string).toLowerCase());
}

/**
 * The conversations a transcript spawned. Appended bytes are read once; a line past the parse cap
 * is skipped without being held.
 */
async function spawnedSubagents(path: string): Promise<string[]> {
  try {
    const info = await stat(path);
    const cached = antigravityScans.get(path);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return [...cached.ids];
    // A longer file was appended to; any other change is read again from the start.
    const resume = cached && info.size > cached.size ? cached : null;
    const scan: SubagentScan = {
      size: info.size,
      mtimeMs: info.mtimeMs,
      offset: resume?.offset ?? 0,
      spawning: resume?.spawning ?? false,
      ids: new Set(resume?.ids),
    };
    const end = info.size;
    if (scan.offset < end) {
      let position = scan.offset;
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      let dropping = false;
      for await (const chunk of createReadStream(path, { start: position, end: end - 1 }) as AsyncIterable<Buffer>) {
        let start = 0;
        for (;;) {
          const newline = chunk.indexOf(10, start);
          if (!dropping) {
            const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
            pending.push(part);
            pendingBytes += part.length;
            if (pendingBytes > PARSE_CAP) {
              dropping = true;
              pending = [];
              pendingBytes = 0;
            }
          }
          if (newline === -1) break;
          if (!dropping) noteSubagents(Buffer.concat(pending).toString("utf8"), scan);
          pending = [];
          pendingBytes = 0;
          dropping = false;
          start = newline + 1;
          scan.offset = position + start;
        }
        position += chunk.length;
      }
      // A last line without its newline is read now, and again once it is complete.
      if (pendingBytes > 0) noteSubagents(Buffer.concat(pending).toString("utf8"), scan);
    }
    antigravityScans.set(path, scan);
    return [...scan.ids];
  } catch {
    // The main transcript stays searchable when its subagents cannot be listed.
    return [];
  }
}

async function resolveAntigravity(record: AgentRecord): Promise<SessionResolution> {
  const id = antigravitySessionId(record.persistence?.sessionId) ?? antigravitySessionId(record.persistence?.nativeHandle);
  if (!id) return { files: [], reason: "no-session" };
  for (const root of antigravityRoots()) {
    const main = await antigravityLog(root, id);
    if (!main) continue;
    const files: SessionResolution["files"] = [{ path: main, kind: "main" }];
    for (const subagent of await spawnedSubagents(main)) {
      if (subagent === id.toLowerCase()) continue;
      const path = await antigravityLog(root, subagent);
      if (path) files.push({ path, kind: "subagent" });
    }
    return { files };
  }
  return { files: [], reason: "file-missing" };
}

// --- Everything else -------------------------------------------------------------------------

const FILE_HANDLE_PROVIDERS = new Set(["omp", "pi"]);

async function resolveByHandle(record: AgentRecord): Promise<SessionResolution> {
  const handle = record.persistence?.nativeHandle ?? null;
  const expectsFile = FILE_HANDLE_PROVIDERS.has(record.provider);
  if (!handle || !isAbsolute(handle) || !basename(handle)) {
    return { files: [], reason: expectsFile ? "no-session" : "unsupported-provider" };
  }
  if (!(await isFile(handle))) {
    return { files: [], reason: expectsFile ? "file-missing" : "unsupported-provider" };
  }
  return { files: [{ path: handle, kind: "main" }] };
}

async function resolveUncached(record: AgentRecord): Promise<SessionResolution> {
  switch (record.provider) {
    case "claude":
      return resolveClaude(record);
    case "codex":
      return resolveCodex(record);
    case "opencode":
      return resolveOpencode(record);
    case "antigravity":
      return resolveAntigravity(record);
    default:
      return resolveByHandle(record);
  }
}

function resolutionKey(record: AgentRecord): string {
  return [
    record.provider,
    record.persistence?.sessionId ?? "",
    record.persistence?.nativeHandle ?? "",
    record.cwd,
  ].join(" ");
}

async function resolveSession(record: AgentRecord): Promise<SessionResolution> {
  // The export behind an OpenCode path goes stale with the database, not with the path, so each
  // resolution checks SQLite for commits before reusing a cached fingerprint.
  if (record.provider === "opencode") return resolveOpencode(record);
  const key = resolutionKey(record);
  const cached = resolutions.get(record.id);
  if (cached && cached.key === key && Date.now() - cached.resolvedAt < RESOLUTION_TTL_MS) {
    return cached.value;
  }
  const value = await resolveUncached(record);
  resolutions.set(record.id, { key, resolvedAt: Date.now(), value });
  return value;
}

export interface IndexedFile {
  agentId: string;
  path: string;
  kind: TranscriptFile["kind"];
  provider: string;
}

/** What the search index has read, by session. */
let indexedFiles = new Map<string, IndexedFile[]>();

export function setIndexedFiles(files: readonly IndexedFile[]): void {
  indexedFiles = new Map();
  for (const file of files) {
    const list = indexedFiles.get(file.agentId);
    if (list) list.push(file);
    else indexedFiles.set(file.agentId, [file]);
  }
}

/**
 * Paseo keeps one chat across a provider switch, but tells plugins only the session it is on now. The
 * files the index read under another provider are the chat's earlier part, while they are on disk.
 */
async function filesBeforeSwitch(record: AgentRecord): Promise<TranscriptFile[]> {
  const files: TranscriptFile[] = [];
  const indexed = indexedFiles.get(record.id) ?? [];
  // Under one provider only, another file is a session the chat left behind (a rewind), not a part of it.
  if (indexed.every((file) => file.provider === record.provider)) return files;
  for (const { path, kind, provider } of indexed) {
    if (!(await isFile(path))) continue;
    files.push({ path, kind, provider, ...(provider === "opencode" ? { rewritten: true } : {}) });
  }
  return files;
}

export async function transcriptAvailability(record: AgentRecord) {
  const { files, reason } = await collectTranscripts(record, true);
  return { searchable: files.length > 0, ...(reason ? { reason } : {}), fileCount: files.length };
}

export function resolveTranscripts(record: AgentRecord): Promise<TranscriptResolution> {
  return collectTranscripts(record, false);
}

async function collectTranscripts(record: AgentRecord, listOnly: boolean): Promise<TranscriptResolution> {
  const { files: current, reason } = listOnly && record.provider === "opencode"
    ? await resolveOpencode(record, true)
    : await resolveSession(record);
  // The current session's files come first, so its main file stays the default.
  const files: TranscriptFile[] = current.map((file) => ({ ...file, provider: record.provider }));
  for (const file of await filesBeforeSwitch(record)) {
    if (!files.some((known) => known.path === file.path)) files.push(file);
  }
  return files.length > 0 ? { files } : { files, ...(reason ? { reason } : {}) };
}
