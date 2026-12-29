import { createRequire } from "node:module";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { paseoHome } from "./paseo-home";

/**
 * Which chats, workspaces and projects exist, asked from the daemon. Paseo 0.23 keeps those records in
 * its own database, so nothing here reads its files. Every list is read to its last page or it throws:
 * a partial list must never pass for the whole one.
 */

export type PaseoApi = PluginHandlerContext["paseo"];
export type AgentEntry = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number];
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
}

interface Page<Entry> {
  entries: Entry[];
  pageInfo: { nextCursor: string | null; hasMore: boolean };
}

async function everyPage<Entry>(what: string, read: (cursor: string | undefined) => Promise<Page<Entry>>): Promise<Entry[]> {
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await read(cursor);
    entries.push(...result.entries);
    if (!result.pageInfo.hasMore) return entries;
    const next = result.pageInfo.nextCursor;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  throw new Error(`Paseo did not return its whole list of ${what}.`);
}

interface HostClient {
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
    return { paseo: host.createPaseoApi(opened), close: () => opened.close().catch(() => undefined) };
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
    const records = await listRecords(paseo);
    return failed === null ? records : { ...records, incomplete: failed };
  } finally {
    await connection?.close();
  }
}

async function listRecords(paseo: PaseoApi): Promise<DaemonRecords> {
  // `includeBackground` came after the oldest supported Paseo, which ignores it.
  const background = { includeBackground: true };
  const [agents, workspaces, projects] = await Promise.all([
    everyPage("chats", (cursor) => paseo.agents.list({
      ...background,
      filter: { includeArchived: true, ...background },
      // A creation time never changes, so a chat that is active while pages are read can't skip one.
      sort: [{ key: "created_at", direction: "asc" }],
      page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    })),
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
