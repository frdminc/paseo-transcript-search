import { type FileHandle, open, stat } from "node:fs/promises";
import type { AgentMatch, Snippet, SnippetRole } from "../shared/contracts";
import { type AgentRecord, mapWithConcurrency } from "./census";
import { segmentCjk } from "./fts-query";
import type { IndexHandle } from "./index-db";
import { PARSE_CAP, type MatchLocator, type SnippetSource, extractSnippet } from "./snippets";
import { type TranscriptFile, resolveTranscripts, transcriptFileName } from "./transcripts";

/**
 * Exact-phrase search for the agent tool. The index's `lines` table narrows a phrase to the
 * transcript lines holding its words in order; each candidate is then read back from its file and
 * checked against the literal text, so a hit means what grep meant. Whatever the index has not
 * reached yet (a tail written since the last sync, a file never indexed) is scanned directly, newest
 * session first, inside a time budget. A search that runs out of time returns what it found and
 * says how much it did not read, rather than failing.
 */

/** Most candidate lines read from the index per search; a very common phrase stops here. */
const CANDIDATE_CAP = 200_000;
/** Candidates checked per session before it counts as having more. */
const VERIFY_PER_AGENT = 24;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const NEWLINE = 10;
const RESOLVE_CONCURRENCY = 32;

const ROLE_RANK: Record<SnippetRole, number> = { user: 0, assistant: 1, tool: 2, other: 3 };
const SOURCE_RANK: Record<SnippetSource, number> = { text: 0, raw: 1, none: 2 };
const TOKEN = /[\p{L}\p{N}]/u;
const ENDS_WITH_WORD = /[\p{L}\p{N}]$/u;
const ENDS_WITH_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

export interface PhraseSearchInput {
  query: string;
  /** The sessions to search, most wanted first: results keep this order. */
  agents: readonly AgentRecord[];
  limit: number;
  perAgentLimit: number;
  /** Wall-clock time the search may take, scanning included. */
  budgetMs: number;
  signal?: AbortSignal;
}

export interface PhraseSearchOutput {
  matches: AgentMatch[];
  searchedAgents: number;
  /** More sessions matched than `limit`, or some session has more hits than were checked. */
  outputTruncated: boolean;
  /** Bytes of transcript the index did not cover and the scan did not reach in time. */
  unscannedBytes: number;
  /** Bytes read directly because the index had not reached them yet. */
  scannedBytes: number;
  candidates: number;
  durationMs: number;
}

interface FileInfo {
  agentId: string;
  provider: string;
  file: TranscriptFile;
}

interface Collector {
  snippets: Map<string, { snippet: Snippet; source: SnippetSource }>;
  hitCount: number;
  more: boolean;
}

interface IndexedFileRow {
  id: number;
  path: string;
  size: number;
  mtime_ms: number;
  byte_offset: number;
  line_count: number;
  indexed_at: string | null;
}

interface CandidateRow {
  file_id: number;
  line: number;
  byte_offset: number;
  byte_length: number;
}

/** True when the query has a word the index can look up; punctuation alone needs grep. */
export function isPhraseQuery(query: string): boolean {
  return TOKEN.test(query);
}

/**
 * The FTS5 phrase for a query. FTS5 tokenizes the phrase with the table's own tokenizer, so
 * punctuation drops out exactly as it did when the line was indexed. The last word may be cut
 * short (the literal can end mid-word), so it matches as a prefix.
 */
export function phraseExpression(query: string): string {
  const trimmed = query.trim();
  const segmented = segmentCjk(trimmed).replace(/\s+/g, " ");
  const quoted = `"${segmented.replace(/"/g, '""')}"`;
  return ENDS_WITH_WORD.test(trimmed) && !ENDS_WITH_CJK.test(trimmed) ? `${quoted}*` : quoted;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive literal match where any run of whitespace in the query matches any other run. */
export function phraseLocator(query: string): MatchLocator {
  const pattern = new RegExp(query.trim().split(/\s+/).map(escapeRegExp).join("\\s+"), "iu");
  return (text) => {
    const match = pattern.exec(text);
    return match ? { index: match.index, length: match[0].length } : null;
  };
}

/** The query's longest word, lowercased: a cheap test a raw JSON line must pass before parsing. */
function prefilterFor(query: string): RegExp {
  const words = query.match(/[\p{L}\p{N}]+/gu) ?? [query];
  const longest = words.reduce((best, word) => (word.length > best.length ? word : best), "");
  return new RegExp(escapeRegExp(longest), "iu");
}

function activityOf(record: AgentRecord): number {
  return Date.parse(record.lastActivityAt ?? record.updatedAt ?? record.createdAt) || 0;
}

/** The records, most recently active first. */
export function byActivity(records: readonly AgentRecord[]): AgentRecord[] {
  return records
    .map((record) => ({ record, at: activityOf(record) }))
    .sort((a, b) => b.at - a.at)
    .map(({ record }) => record);
}

export async function phraseSearch(input: PhraseSearchInput, handle: IndexHandle): Promise<PhraseSearchOutput> {
  const startedAt = Date.now();
  const deadline = startedAt + input.budgetMs;
  const locate = phraseLocator(input.query);
  const prefilter = prefilterFor(input.query);
  const collectors = new Map<string, Collector>();
  const collectorOf = (agentId: string): Collector => {
    let collector = collectors.get(agentId);
    if (!collector) {
      collector = { snippets: new Map(), hitCount: 0, more: false };
      collectors.set(agentId, collector);
    }
    return collector;
  };
  /** Checks one transcript line and records it when the literal is really there. */
  const consider = (info: FileInfo, raw: string, lineNumber: number, clipped: boolean): boolean => {
    const { body, source } = extractSnippet(raw, info.provider, locate, clipped);
    if (source === "none") return false;
    if (info.provider === "antigravity" && source !== "text") return false;
    const collector = collectorOf(info.agentId);
    collector.hitCount += 1;
    const key = `${body.role}\u0000${body.before}${body.match}${body.after}`;
    if (!collector.snippets.has(key)) {
      collector.snippets.set(key, {
        snippet: { file: info.file.kind, lineNumber, ...body, fileName: transcriptFileName(info.file) },
        source,
      });
    }
    return true;
  };

  // Which files belong to which selected session, and how far the index has read each.
  const db = handle.db;
  const indexedRows = new Map<string, IndexedFileRow>();
  for (const row of db.prepare("SELECT id, path, size, mtime_ms, byte_offset, line_count, indexed_at FROM files").all() as unknown as IndexedFileRow[]) {
    indexedRows.set(row.path, row);
  }
  const filesById = new Map<number, FileInfo>();
  const gaps: { info: FileInfo; start: number; firstLine: number; end: number }[] = [];
  let searchedAgents = 0;
  const order = new Map<string, number>();
  for (const [index, agent] of input.agents.entries()) order.set(agent.id, index);
  const resolved = await mapWithConcurrency(input.agents, RESOLVE_CONCURRENCY, async (agent) => {
    const { files } = await resolveTranscripts(agent);
    const sized = await Promise.all(files.map(async (file) => {
      try {
        const { size, mtimeMs } = await stat(file.path);
        return { file, size, mtimeMs };
      } catch {
        return null;
      }
    }));
    return { agent, files: files.length, sized };
  });
  for (const { agent, files, sized } of resolved) {
    if (files > 0) searchedAgents += 1;
    for (const entry of sized) {
      if (!entry) continue;
      const { file, size, mtimeMs } = entry;
      const info: FileInfo = { agentId: agent.id, provider: file.provider, file };
      const row = indexedRows.get(file.path);
      // A file that shrank, or a rewritten export that changed at all, no longer matches the index.
      const changed = file.rewritten === true && (row?.size !== size || row?.mtime_ms !== mtimeMs);
      const usable = row !== undefined && !changed && size >= row.byte_offset;
      if (usable) filesById.set(row.id, info);
      const start = usable ? row.byte_offset : 0;
      if (size > start) gaps.push({ info, start, firstLine: usable ? row.line_count + 1 : 1, end: size });
    }
  }

  // 1. The index: every line holding the phrase's words in order, checked against the literal.
  const candidates = new Map<string, CandidateRow[]>();
  let candidateCount = 0;
  let capped = false;
  const statement = db.prepare(
    "SELECT r.file_id, r.line, r.byte_offset, r.byte_length FROM lines JOIN line_rows r ON r.id = lines.rowid WHERE lines MATCH ? AND r.file_id IN (SELECT value FROM json_each(?))",
  );
  for (const row of statement.iterate(phraseExpression(input.query), JSON.stringify([...filesById.keys()])) as Iterable<CandidateRow>) {
    candidateCount += 1;
    if (candidateCount > CANDIDATE_CAP) {
      capped = true;
      break;
    }
    const info = filesById.get(Number(row.file_id));
    if (!info) continue;
    const list = candidates.get(info.agentId);
    if (list) list.push(row);
    else candidates.set(info.agentId, [row]);
  }

  const handles = new Map<number, FileHandle>();
  try {
    let found = 0;
    const ranked = [...candidates.keys()].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    for (const agentId of ranked) {
      if (input.signal?.aborted) break;
      // One more session than asked for tells the caller there is more.
      if (found > input.limit) break;
      const rows = (candidates.get(agentId) ?? []).sort((a, b) => a.file_id - b.file_id || a.line - b.line);
      let checked = 0;
      let hit = false;
      for (const row of rows) {
        if (checked >= VERIFY_PER_AGENT) {
          collectorOf(agentId).more = true;
          break;
        }
        checked += 1;
        const info = filesById.get(Number(row.file_id));
        if (!info) continue;
        const raw = await readLine(handles, Number(row.file_id), info.file.path, Number(row.byte_offset), Number(row.byte_length));
        if (raw !== null && consider(info, raw, Number(row.line), false)) hit = true;
      }
      if (hit) found += 1;
    }
  } finally {
    await Promise.all([...handles.values()].map((fd) => fd.close().catch(() => undefined)));
  }

  // 2. What the index has not read yet, newest session first, until the budget runs out.
  gaps.sort((a, b) => (order.get(a.info.agentId) ?? 0) - (order.get(b.info.agentId) ?? 0));
  let scannedBytes = 0;
  let unscannedBytes = 0;
  for (const gap of gaps) {
    if (Date.now() >= deadline || input.signal?.aborted) {
      unscannedBytes += gap.end - gap.start;
      continue;
    }
    const reached = await scanRange(gap.info, gap.start, gap.end, gap.firstLine, deadline, prefilter, consider, input.signal);
    scannedBytes += reached - gap.start;
    unscannedBytes += gap.end - reached;
  }

  const matches: AgentMatch[] = [];
  for (const [agentId, collector] of collectors) {
    let ordered = [...collector.snippets.values()].sort(
      (a, b) =>
        SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
        ROLE_RANK[a.snippet.role] - ROLE_RANK[b.snippet.role] ||
        a.snippet.lineNumber - b.snippet.lineNumber,
    );
    if (ordered.some((entry) => entry.snippet.role !== "other")) {
      ordered = ordered.filter((entry) => entry.snippet.role !== "other");
    }
    const kept = ordered.slice(0, input.perAgentLimit).map((entry) => entry.snippet);
    if (kept.length === 0) continue;
    matches.push({
      agentId,
      snippets: kept,
      truncated: kept.length < collector.snippets.size || collector.more,
      hitCount: collector.hitCount,
    });
  }
  matches.sort((a, b) => (order.get(a.agentId) ?? 0) - (order.get(b.agentId) ?? 0));

  return {
    matches: matches.slice(0, input.limit),
    searchedAgents,
    outputTruncated: capped || matches.length > input.limit || matches.some((match) => match.truncated),
    unscannedBytes,
    scannedBytes,
    candidates: Math.min(candidateCount, CANDIDATE_CAP),
    durationMs: Date.now() - startedAt,
  };
}

async function readLine(
  handles: Map<number, FileHandle>,
  fileId: number,
  path: string,
  offset: number,
  length: number,
): Promise<string | null> {
  try {
    let fd = handles.get(fileId);
    if (!fd) {
      fd = await open(path, "r");
      handles.set(fileId, fd);
    }
    const buffer = Buffer.allocUnsafe(Math.min(length, PARSE_CAP));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, offset);
    const view = buffer.subarray(0, bytesRead);
    // A newline inside means the file changed under the index; the hit is not trusted.
    if (view.includes(NEWLINE)) return null;
    return view.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Reads [start, end) line by line, handing lines that pass the prefilter to `consider`. Returns the
 * offset it reached: `end`, or the start of the first unread line when the deadline passed.
 */
async function scanRange(
  info: FileInfo,
  start: number,
  end: number,
  firstLine: number,
  deadline: number,
  prefilter: RegExp,
  consider: (info: FileInfo, raw: string, lineNumber: number, clipped: boolean) => boolean,
  signal: AbortSignal | undefined,
): Promise<number> {
  let fd: FileHandle | null = null;
  try {
    fd = await open(info.file.path, "r");
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let position = start;
    let lineStart = start;
    let lineNumber = firstLine;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    while (position < end) {
      if (Date.now() >= deadline || signal?.aborted) return lineStart;
      const { bytesRead } = await fd.read(buffer, 0, Math.min(READ_CHUNK_BYTES, end - position), position);
      if (bytesRead === 0) break;
      const view = buffer.subarray(0, bytesRead);
      let from = 0;
      for (;;) {
        const newline = view.indexOf(NEWLINE, from);
        if (newline === -1) {
          if (pendingBytes <= PARSE_CAP) pending.push(Buffer.from(view.subarray(from)));
          pendingBytes += bytesRead - from;
          break;
        }
        const tail = view.subarray(from, newline);
        const whole = pending.length === 0 ? tail : Buffer.concat([...pending, tail]);
        const clipped = pendingBytes + tail.length > PARSE_CAP;
        const text = (clipped ? whole.subarray(0, PARSE_CAP) : whole).toString("utf8");
        if (prefilter.test(text)) consider(info, text, lineNumber, clipped);
        pending = [];
        pendingBytes = 0;
        lineNumber += 1;
        lineStart = position + newline + 1;
        from = newline + 1;
      }
      position += bytesRead;
    }
    // A trailing partial line is a write in progress, as for the indexer.
    return end;
  } catch {
    return end;
  } finally {
    await fd?.close();
  }
}
