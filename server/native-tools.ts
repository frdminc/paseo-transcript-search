import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { buildCensus, loadAgentRecords } from "./census";
import { getIndexHandle, getIndexStatus, requestSync } from "./indexer";
import { byActivity, isPhraseQuery, phraseSearch } from "./phrase-search";
import { runSearch } from "./search";
import { type AgentMatch, EXCERPT_MAX_RADIUS, MAX_SEARCH_AGENTS } from "../shared/contracts";
import { assertWholeList, connectDaemonFromCall } from "./daemon";
import { registerAgentTools } from "./agent-tools";
import { excerptForAgent } from "./excerpt";
import { messagesAsText, serverId, sessionHeading, sessionIndex } from "./sessions";

export function contributeAgentTools(server: PluginServerContext) {
  return registerAgentTools(server, [defineAgentTool({
    name: "transcript_search_conversations", description: "Search active and archived conversation transcripts on this host. Defaults to this workspace; choose project or host only when broader history is needed. Returns bounded matching snippets with each session's title, workspace and line numbers; read the turns around a line with transcript_read_conversation. Never restores or starts agents.",
    input: z.object({ query: z.string().min(1).max(500), scope: z.enum(["workspace", "project", "host"]).default("workspace"), limit: z.number().int().min(1).max(50).default(10) }).strict(),
    async execute({ query, scope, limit }, { agent, paseo, signal }) {
      connectDaemonFromCall(paseo);
      if (signal.aborted) throw new Error("Tool call cancelled.");
      const census = await buildCensus();
      const workspace = census.workspaces.find(w => w.workspaceId === agent.workspaceId);
      const allowed = new Set(census.workspaces.filter(w => scope === "host" || scope === "project" && workspace?.projectId != null && w.projectId === workspace.projectId || scope === "workspace" && w.workspaceId === agent.workspaceId).map(w => w.workspaceId));
      const selected = census.agents.filter(a => a.transcript.searchable && (scope === "host" || a.workspaceId != null && allowed.has(a.workspaceId)));
      const found = await searchSessions(query, selected.map(a => a.id), limit, signal);
      if ("error" in found) return { text: found.error, isError: true };
      const { matches, searchedAgents, truncated } = found;
      const missing = census.incomplete && `Chats without a project were not searched, because Paseo couldn't list them: ${census.incomplete}`;
      const coverage = missing ? { ...found.coverage, incomplete: true, note: [found.coverage.note, missing].filter(Boolean).join(" ") } : found.coverage;
      // Session facts let the agent (and the chat row) say which conversation a hit came from.
      const sessions = sessionIndex(census);
      const described = matches.slice(0, limit).map(match => {
        const info = sessions.get(match.agentId)?.info;
        return info ? { ...match, title: info.title, workspace: info.workspaceLine, provider: info.providerLabel, lastActivityAt: info.lastActivityAt, archived: info.archived } : match;
      });
      const result = { query, matches: described, searchedAgents, selectedAgents: selected.length, outputTruncated: truncated, scope, ...coverage };
      return { text: JSON.stringify(result), structuredContent: result };
    },
  }), defineAgentTool({
    name: "transcript_read_conversation", description: "Read the turns around one line of a conversation transcript on this host, using an agentId and line from transcript_search_conversations (pass its fileName for a subagent line, and the query to centre a long message on it). Without a line, returns how the session started and its last turns. Read-only; never restores or starts agents.",
    input: z.object({ agentId: z.string().min(1), line: z.number().int().positive().optional(), fileName: z.string().min(1).max(300).optional(), query: z.string().min(1).max(500).optional(), radius: z.number().int().min(0).max(EXCERPT_MAX_RADIUS).default(3) }).strict(),
    async execute({ agentId, line, fileName, query, radius }, { paseo, signal }) {
      connectDaemonFromCall(paseo);
      if (signal.aborted) throw new Error("Tool call cancelled.");
      const census = await buildCensus();
      const session = sessionIndex(census).get(agentId);
      if (!session) {
        assertWholeList(census);
        return { text: "No session with that agentId on this host.", isError: true };
      }
      const excerpt = await excerptForAgent(agentId, fileName, { lineNumber: line, radius, signal, ...(query ? { query } : {}) });
      if (excerpt.error && excerpt.messages.length === 0) return { text: excerpt.error, isError: true };
      const host = await serverId();
      const body = [
        sessionHeading(session.info, agentId, host),
        excerpt.opening ? `It started with:\n\n${messagesAsText([excerpt.opening])}` : null,
        excerpt.messages.length ? `${line === undefined ? "Last turns" : `Around line ${line}`}${excerpt.file === "subagent" ? " (subagent)" : ""}:\n\n${messagesAsText(excerpt.messages, excerpt.target)}` : `Line ${line} holds nothing readable.`,
        excerpt.error ?? null,
      ].filter(Boolean).join("\n\n");
      const result = { agentId, title: session.info.title, workspace: session.info.workspaceLine, line: line ?? null, file: excerpt.file, target: excerpt.target, messages: excerpt.messages, opening: excerpt.opening };
      return { text: body, structuredContent: result };
    },
  })], true);
}

/** Time a search may take before it answers with what it has. */
const SEARCH_BUDGET_MS = 10_000;

interface Found {
  matches: AgentMatch[];
  searchedAgents: number;
  truncated: boolean;
  /** Present when part of the history was not searched: what was left and why. */
  coverage: { incomplete?: true; note?: string; unscannedBytes?: number; indexedFiles?: number; totalFiles?: number };
}

/**
 * Exact phrase over the selected sessions. The index answers when this Node has one (and is asked
 * to catch up, so the next call reads less directly); grep covers a Node without SQLite and a
 * query with no word in it. Either way a slow search returns the hits it already has.
 */
async function searchSessions(query: string, agentIds: string[], limit: number, signal: AbortSignal): Promise<Found | { error: string }> {
  const handle = isPhraseQuery(query) ? getIndexHandle() : null;
  if (handle) {
    requestSync("agent-tool");
    const wanted = new Set(agentIds);
    const agents = byActivity((await loadAgentRecords()).filter(record => wanted.has(record.id)));
    const result = await phraseSearch({ query, agents, limit, perAgentLimit: 3, budgetMs: SEARCH_BUDGET_MS, signal }, handle);
    if (signal.aborted) throw new Error("Tool call cancelled.");
    const status = getIndexStatus();
    const coverage: Found["coverage"] = result.unscannedBytes > 0
      ? { incomplete: true, unscannedBytes: result.unscannedBytes, indexedFiles: status.indexedFiles, totalFiles: status.totalFiles,
          note: `The search index is still being built (${status.indexedFiles} of ${status.totalFiles} files); ${Math.ceil(result.unscannedBytes / 1e6)} MB of older history was not searched yet. Newest sessions are covered first; try again in a few minutes for the rest.` }
      : {};
    return { matches: result.matches, searchedAgents: result.searchedAgents, truncated: result.outputTruncated, coverage };
  }
  const matches: AgentMatch[] = [];
  let searchedAgents = 0, truncated = false, timedOut = false;
  for (let offset = 0; offset < agentIds.length; offset += MAX_SEARCH_AGENTS) {
    if (signal.aborted) throw new Error("Tool call cancelled.");
    const result = await runSearch({ query, mode: "regex", regex: false, caseSensitive: false, agentIds: agentIds.slice(offset, offset + MAX_SEARCH_AGENTS), perAgentLimit: 3 }, signal);
    // A search cut short by time still found something; only an empty one is an error.
    if (result.error?.code === "timeout") timedOut = true;
    else if (result.error) return { error: result.error.message };
    searchedAgents += result.searchedAgents;
    matches.push(...result.matches);
    truncated ||= result.outputTruncated;
    if (timedOut) break;
    if (matches.length >= limit) { truncated ||= matches.length > limit || offset + MAX_SEARCH_AGENTS < agentIds.length; break; }
  }
  if (timedOut && matches.length === 0) return { error: "The history search took too long and was cut short." };
  return { matches: matches.slice(0, limit), searchedAgents, truncated: truncated || timedOut, coverage: timedOut ? { incomplete: true, note: "The search ran out of time; these are the hits found before it stopped." } : {} };
}
