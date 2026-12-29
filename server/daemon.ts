import { createRequire } from "node:module";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { paseoHome } from "./paseo-home";

/**
 * Which chats, workspaces and projects exist, asked from the daemon. Paseo 0.23 keeps those records in
 * its own database, so nothing here reads its files. Every list is read to its last page or it throws:
 * a partial list must never pass for the whole one.
 */

export type PaseoApi = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number];
type ListedSnapshot = ListedAgent["agent"];
/** What the plugin uses of a listed chat. The rest is dropped, with the provider credentials in `persistence.metadata`. */
export interface AgentEntry {
  agent: Pick<ListedSnapshot, "id" | "provider" | "cwd" | "workspaceId" | "createdAt" | "updatedAt" | "title" | "status" | "archivedAt" | "labels" | "model" | "internal" | "providerUnavailable"> & {
    persistence: { provider: string; sessionId: string; nativeHandle?: string } | null;
  };
  project: ListedAgent["project"];
}
export type WorkspaceEntry = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
export type ProjectEntry = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];

export interface DaemonRecords {
  agents: AgentEntry[];
  workspaces: WorkspaceEntry[];
  projects: ProjectEntry[];
  /** Why chats without a project are missing from these lists; absent when they are whole. */
  incomplete?: string;
}

/** For a chat that wasn't found: a list that lacks chats can't say it doesn't exist, so that is an error. */
export function assertWholeList({ incomplete }: { incomplete?: string }): void {
  if (incomplete) throw new Error(`Couldn't look up this session, try again in a moment: ${incomplete}`);
}

/** The protocol's largest page. */
const PAGE_SIZE = 200;
const MAX_PAGES = 5_000;
/** A page of the last changed chats; most reads need one. */
const CHANGED_PAGE_SIZE = 50;
/** How far a read of the changes reaches back past the start of the read before it. */
const CHANGES_OVERLAP_MS = 60_000;
/** Deleting a chat or its project changes no time, so the whole list is read again after this. */
const WHOLE_LIST_EVERY_MS = 10 * 60_000;

let own: PaseoApi | null = null;
let fromCall: PaseoApi | null = null;

/**
 * Paseo 0.23 gives the server entry a client that lives as long as the plugin, and closes a call's
 * client when the call ends, so a background sync must use the entry's. Older versions only hand one
 * to each call, and it is the plugin's own.
 */
export function connectDaemon(paseo: PaseoApi | undefined): void {
  own = paseo ?? null;
}

export function connectDaemonFromCall(paseo: PaseoApi | undefined): void {
  if (paseo) fromCall = paseo;
}

export function disconnectDaemon(): void {
  own = null;
  fromCall = null;
  known = null;
}

interface Page<Entry> {
  entries: Entry[];
  pageInfo: { nextCursor: string | null; hasMore: boolean };
}

/** Every page, or those up to the first whose entries make `enough` true. */
async function everyPage<Entry>(what: string, read: (cursor: string | undefined) => Promise<Page<Entry>>, enough: (page: Entry[]) => boolean = () => false): Promise<Entry[]> {
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await read(cursor);
    entries.push(...result.entries);
    if (!result.pageInfo.hasMore || enough(result.entries)) return entries;
    const next = result.pageInfo.nextCursor;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  throw new Error(`Paseo did not return its whole list of ${what}.`);
}

interface HistoryRequest {
  filter: { includeBackground: boolean };
  sort: { key: "created_at" | "updated_at"; direction: "asc" | "desc" }[];
  page: { limit: number; cursor?: string };
}
interface HostClient {
  /** Paseo's list of all chats, archived ones included. */
  fetchAgentHistory(request: HistoryRequest): Promise<Page<ListedAgent>>;
  connect(): Promise<void>;
  close(): Promise<void>;
}
interface HostModules {
  readDaemonInstance(home: string): Promise<{ ownerEndpoint?: string } | null>;
  createHostClient(endpoint: string, options: Record<string, unknown>): HostClient;
  createPaseoApi(client: HostClient): PaseoApi;
  CLIENT_CAPS?: { projectlessWorkspaces?: string };
}

/** Paseo's own client. A plugin's process runs a file of Paseo's server package, so it always matches the daemon. */
function hostModules(): HostModules | null {
  if (!process.argv[1]) return null;
  const load = createRequire(process.argv[1]);
  try {
    load.resolve("@getpaseo/server/daemon-files");
  } catch {
    return null;
  }
  return { ...load("@getpaseo/server/daemon-files"), ...load("@getpaseo/client/node"), ...load("@getpaseo/client"), ...load("@getpaseo/protocol/client-capabilities") } as HostModules;
}

interface Connection {
  paseo: PaseoApi;
  client: HostClient;
  close(): Promise<void>;
}

/**
 * A connection for one listing, which its caller closes, or why there is none. The daemon leaves chats
 * without a project out for a client that doesn't say it knows them, and the client it hands to plugins
 * doesn't. Null on a Paseo older than those chats, whose lists are whole without it.
 */
async function openConnection(): Promise<Connection | { failed: string } | null> {
  let client: HostClient | null = null;
  try {
    const host = hostModules();
    if (!host?.CLIENT_CAPS?.projectlessWorkspaces) return null;
    // Missing while the daemon starts, or when its record is stale.
    const endpoint = (await host.readDaemonInstance(paseoHome()))?.ownerEndpoint;
    if (!endpoint) throw new Error("Paseo's local address was not found.");
    client = host.createHostClient(endpoint, {
      clientId: "paseo-transcript-search",
      clientType: "cli",
      capabilities: { projectless_workspaces: true },
      reconnect: { enabled: false },
      connectTimeoutMs: 10_000,
      suppressSendErrors: true,
    });
    await client.connect();
    const opened = client;
    return { paseo: host.createPaseoApi(opened), client: opened, close: () => opened.close().catch(() => undefined) };
  } catch (error) {
    await client?.close().catch(() => undefined);
    const failed = error instanceof Error ? error.message : String(error);
    console.warn(`Transcript Search can't list chats without a project: ${failed}`);
    return { failed };
  }
}

/**
 * Archived and background records included. Without a connection of its own the plugin lists through
 * Paseo's: chats without a project are missing then, the index keeps their rows, and the records say so.
 */
export async function readDaemonRecords(): Promise<DaemonRecords> {
  const opened = await openConnection();
  const failed = opened && "failed" in opened ? opened.failed : null;
  const connection = opened && "paseo" in opened ? opened : null;
  try {
    const paseo = connection?.paseo ?? own ?? fromCall;
    if (!paseo) throw new Error("Transcript Search is not connected to Paseo yet.");
    const records = await listRecords(paseo, connection ? () => listChats(connection.client) : () => listChatsThroughPaseo(paseo));
    return failed === null ? records : { ...records, incomplete: failed };
  } finally {
    await connection?.close();
  }
}

function toEntry({ agent, project }: ListedAgent): AgentEntry {
  const { persistence } = agent;
  return {
    agent: {
      id: agent.id,
      provider: agent.provider,
      cwd: agent.cwd,
      workspaceId: agent.workspaceId,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      title: agent.title,
      status: agent.status,
      archivedAt: agent.archivedAt,
      labels: agent.labels,
      internal: agent.internal,
      providerUnavailable: agent.providerUnavailable,
      model: agent.model ?? agent.runtimeInfo?.model ?? null,
      persistence: persistence ? { provider: persistence.provider, sessionId: persistence.sessionId, nativeHandle: persistence.nativeHandle } : null,
    },
    project,
  };
}

/** The chats as of the last read on the plugin's own connection. */
let known: { chats: Map<string, AgentEntry>; readAt: number; wholeAt: number } | null = null;

/**
 * Any page of `agents.list` with archived chats makes Paseo 0.23 read and parse every chat it has, on its
 * main thread. The history request reads only the page's own, and after the first listing this asks for
 * the last changed chats alone: archiving, restoring and renaming a chat all move its update time.
 */
async function listChats(client: HostClient): Promise<AgentEntry[]> {
  const readAt = Date.now();
  const read = (key: "created_at" | "updated_at", direction: "asc" | "desc", limit: number) => async (cursor: string | undefined) => {
    const { entries, pageInfo } = await client.fetchAgentHistory({
      filter: { includeBackground: true },
      sort: [{ key, direction }],
      page: { limit, ...(cursor ? { cursor } : {}) },
    });
    return { entries: entries.map(toEntry), pageInfo };
  };
  const before = known && readAt - known.wholeAt < WHOLE_LIST_EVERY_MS ? known : null;
  // A creation time never changes, so a chat that is active while pages are read can't skip one.
  // One that moves up while the changes are read is among the changes of the next read.
  const entries = before
    ? await everyPage("changed chats", read("updated_at", "desc", CHANGED_PAGE_SIZE), (page) => {
        const last = page.at(-1);
        return last !== undefined && Date.parse(last.agent.updatedAt) < before.readAt - CHANGES_OVERLAP_MS;
      })
    : await everyPage("chats", read("created_at", "asc", PAGE_SIZE));
  const chats = new Map(before?.chats);
  for (const entry of entries) chats.set(entry.agent.id, entry);
  known = { chats, readAt, wholeAt: before?.wholeAt ?? readAt };
  // The history request also returns chats of a provider that isn't installed; `agents.list` doesn't.
  return [...chats.values()].filter(({ agent }) => !agent.providerUnavailable);
}

/** Without a connection of its own the plugin has only the costly list. */
async function listChatsThroughPaseo(paseo: PaseoApi): Promise<AgentEntry[]> {
  // `includeBackground` came after the oldest supported Paseo, which ignores it.
  const background = { includeBackground: true };
  const entries = await everyPage("chats", (cursor) => paseo.agents.list({
    ...background,
    filter: { includeArchived: true, ...background },
    sort: [{ key: "created_at", direction: "asc" }],
    page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
  }));
  return entries.map(toEntry);
}

async function listRecords(paseo: PaseoApi, chats: () => Promise<AgentEntry[]>): Promise<DaemonRecords> {
  const background = { includeBackground: true };
  const [agents, workspaces, projects] = await Promise.all([
    chats(),
    everyPage("workspaces", (cursor) => paseo.workspaces.list({
      ...background,
      filter: background,
      sort: [{ key: "name", direction: "asc" }],
      page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    })),
    paseo.projects.list().then((result) => result.projects),
  ]);
  return { agents, workspaces, projects };
}
