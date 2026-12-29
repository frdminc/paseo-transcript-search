import { resolve } from "node:path";
import type { RpcOutput } from "@getpaseo/plugin";
import type {
  AgentStatus,
  AgentSummary,
  ProjectSummary,
  WorkspaceSummary,
  listHistory,
} from "../shared/contracts";
import { AGENT_STATUSES } from "../shared/contracts";
import { type AgentEntry, type DaemonRecords, type ProjectEntry, type WorkspaceEntry, assertWholeList, readDaemonRecords } from "./daemon";
import { transcriptAvailability } from "./transcripts";

/**
 * The history's sessions, workspaces and projects, built from what the daemon lists. Its workspace
 * list has only live workspaces; an archived one is rebuilt from the placement its agents carry.
 *
 * An agent's persistence handle carries provider credentials in `metadata`. Records are built field by
 * field without it, so it never reaches a summary, and raw entries are never logged.
 */

/** How many agents resolve their transcript files at once. */
const RESOLVE_CONCURRENCY = 16;
/** One search reads the records several times; within this time they share one listing. */
const RECORDS_TTL_MS = 15_000;

export interface WorkspaceRecord {
  workspaceId: string;
  projectId: string | null;
  cwd: string;
  kind: string | null;
  displayName: string | null;
  title: string | null;
  branch: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  archivedAt: string | null;
  pinnedAt: string | null;
  labels: string[];
}

export interface ProjectRecord {
  projectId: string;
  rootPath: string;
  kind: string | null;
  displayName: string | null;
  customName: string | null;
  archivedAt: string | null;
}

export interface SessionHandle {
  provider?: string;
  sessionId?: string | null;
  nativeHandle?: string | null;
}

export interface AgentRecord {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string | null;
  createdAt: string;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  title?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  /** Agent labels, not the workspace labels above: a plugin marks the helpers it spawns here. */
  labels?: Record<string, unknown> | null;
  model?: string | null;
  persistence?: SessionHandle | null;
}

let cached: { at: number; records: CensusRecords } | null = null;
let reading: Promise<CensusRecords> | null = null;
/** Moves when the caches are cleared, so a listing in flight then is not kept. */
let generation = 0;

export function clearCensusCaches(): void {
  cached = null;
  reading = null;
  generation += 1;
  hideHelpers = true;
}

function toAgentRecord({ agent }: AgentEntry): AgentRecord {
  const { persistence } = agent;
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId ?? null,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    title: agent.title,
    status: agent.status,
    archivedAt: agent.archivedAt ?? null,
    labels: agent.labels,
    model: agent.model ?? null,
    persistence: persistence
      ? { provider: persistence.provider, sessionId: persistence.sessionId, nativeHandle: persistence.nativeHandle ?? null }
      : null,
  };
}

function toWorkspaceRecord(entry: WorkspaceEntry): WorkspaceRecord {
  return {
    workspaceId: entry.id,
    projectId: entry.projectId,
    cwd: entry.workspaceDirectory ?? entry.projectRootPath ?? "",
    kind: entry.workspaceKind,
    displayName: entry.name,
    title: entry.title ?? null,
    // Newer than the SDK types this plugin builds with.
    branch: (entry as WorkspaceEntry & { branch?: string | null }).branch ?? entry.gitRuntime?.currentBranch ?? null,
    createdAt: entry.createdAt ?? null,
    updatedAt: entry.activityAt,
    archivedAt: null,
    pinnedAt: entry.pinnedAt ?? null,
    labels: entry.labels ?? [],
  };
}

function toProjectRecord(entry: ProjectEntry): ProjectRecord {
  return {
    projectId: entry.projectId,
    rootPath: entry.projectRootPath,
    kind: entry.projectKind,
    displayName: entry.projectDisplayName,
    customName: entry.projectCustomName ?? null,
    archivedAt: null,
  };
}

function latest(a: string | null, b: string | null | undefined): string | null {
  return (Date.parse(b ?? "") || 0) > (Date.parse(a ?? "") || 0) ? b ?? null : a;
}

function toCensusRecords(listed: DaemonRecords): CensusRecords {
  const workspaces = new Map(listed.workspaces.map((entry) => [entry.id, toWorkspaceRecord(entry)]));
  const projects = new Map(listed.projects.map((entry) => [entry.projectId, toProjectRecord(entry)]));
  const archivedWorkspaces = new Set<WorkspaceRecord>();
  const archivedProjects = new Set<ProjectRecord>();
  const agents = new Map<string, AgentRecord>();
  for (const entry of listed.agents) {
    if (entry.agent.internal) continue;
    const record = toAgentRecord(entry);
    agents.set(record.id, record);
    const placement = entry.project;
    if (!record.workspaceId || !placement) continue;
    const at = record.archivedAt ?? record.updatedAt ?? record.createdAt;
    let workspace = workspaces.get(record.workspaceId);
    if (!workspace) {
      workspace = {
        workspaceId: record.workspaceId,
        projectId: placement.projectKey,
        cwd: placement.checkout.cwd,
        kind: null,
        displayName: placement.workspaceName ?? null,
        title: null,
        branch: placement.checkout.currentBranch,
        createdAt: null,
        updatedAt: null,
        archivedAt: at,
        pinnedAt: null,
        labels: [],
      };
      workspaces.set(record.workspaceId, workspace);
      archivedWorkspaces.add(workspace);
    } else if (archivedWorkspaces.has(workspace)) workspace.archivedAt = latest(workspace.archivedAt, at);
    const project = projects.get(placement.projectKey);
    if (!project) {
      const added: ProjectRecord = {
        projectId: placement.projectKey,
        rootPath: placement.checkout.mainRepoRoot ?? placement.checkout.cwd,
        kind: null,
        displayName: placement.projectName,
        customName: null,
        archivedAt: at,
      };
      projects.set(added.projectId, added);
      archivedProjects.add(added);
    } else if (archivedProjects.has(project)) project.archivedAt = latest(project.archivedAt, at);
  }
  return { workspaces: [...workspaces.values()], projects: [...projects.values()], agents: [...agents.values()], ...(listed.incomplete ? { incomplete: listed.incomplete } : {}) };
}

/** Every record the daemon lists. A failed listing throws; it never turns into an empty one. */
async function readRecords(fresh: boolean): Promise<CensusRecords> {
  if (!fresh && cached && Date.now() - cached.at < RECORDS_TTL_MS) return cached.records;
  if (reading) return reading;
  const started = generation;
  const current = readDaemonRecords().then(toCensusRecords);
  reading = current;
  try {
    const records = await current;
    if (started === generation) cached = { at: Date.now(), records };
    return records;
  } finally {
    if (reading === current) reading = null;
  }
}

/**
 * Agents other plugins spawn to do bookkeeping, identified by an agent label. The SDK cannot mark an
 * agent internal, so these look like ordinary sessions and bury real results with copies of the
 * text they were asked to summarize. Herald's summarizer is the known case.
 */
const HELPER_LABELS: ReadonlyArray<readonly [key: string, value: string]> = [["herald.role", "summarizer"]];
let hideHelpers = true;

/** Applies the setting; true when that changed which records are listed. */
export function setHideHelperAgents(hide: boolean): boolean {
  if (hide === hideHelpers) return false;
  hideHelpers = hide;
  return true;
}

function isHiddenHelper(record: AgentRecord): boolean {
  return hideHelpers && HELPER_LABELS.some(([key, value]) => record.labels?.[key] === value);
}

/**
 * Every agent record the daemon lists, archived ones included, internal and (by default) helper agents excluded.
 * Only the search index passes `includeHelpers`: it holds helpers too, so the setting applies at once
 * in both directions, and every ranked search is narrowed to the listed records when it runs.
 */
export async function loadAgentRecords({ includeHelpers = false, fresh = false } = {}): Promise<AgentRecord[]> {
  const { agents } = await readRecords(fresh);
  return agents.filter((record) => includeHelpers || !isHiddenHelper(record));
}

/**
 * One session, listing again when it is newer than the shared listing (`fresh` skips that listing).
 * Undefined only when Paseo's whole list lacks it.
 */
export async function findAgentRecord(agentId: string, { fresh = false } = {}): Promise<AgentRecord | undefined> {
  const find = (records: CensusRecords) => records.agents.find((record) => record.id === agentId && !isHiddenHelper(record));
  const shared = fresh ? undefined : find(await readRecords(false));
  if (shared) return shared;
  const records = await readRecords(true);
  const found = find(records);
  if (!found) assertWholeList(records);
  return found;
}

function normalizeCwd(cwd: string): string {
  return resolve(cwd).replace(/[\\/]+$/, "");
}

function normalizeStatus(value: string | null | undefined): AgentStatus {
  return (AGENT_STATUSES as readonly string[]).includes(value ?? "")
    ? (value as AgentStatus)
    : "unknown";
}

function toWorkspaceSummary(record: WorkspaceRecord): WorkspaceSummary {
  return { ...record, autoArchivedChangeRequestUrl: null };
}

export async function mapWithConcurrency<Item, Result>(
  items: readonly Item[],
  limit: number,
  work: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results = new Array<Result>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as Item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface CensusRecords {
  workspaces: WorkspaceRecord[];
  projects: ProjectRecord[];
  agents: AgentRecord[];
  /** Why chats without a project are missing (`DaemonRecords.incomplete`). */
  incomplete?: string;
}

/** The records the census and the search index are both built from. */
export async function loadCensusRecords(options: { includeHelpers?: boolean; fresh?: boolean } = {}): Promise<CensusRecords> {
  const { workspaces, projects, incomplete, agents: listed } = await readRecords(options.fresh ?? false);
  const agents = listed.filter(record => options.includeHelpers || !isHiddenHelper(record));
  return { workspaces, projects, agents, ...(incomplete ? { incomplete } : {}) };
}

export interface WorkspaceLookup {
  byId: Map<string, WorkspaceRecord>;
  byCwd: Map<string, WorkspaceRecord>;
}

export function buildWorkspaceLookup(workspaces: readonly WorkspaceRecord[]): WorkspaceLookup {
  const byId = new Map<string, WorkspaceRecord>();
  const byCwd = new Map<string, WorkspaceRecord>();
  // Archived first so a live workspace sharing the directory wins the cwd fallback.
  const ordered = [...workspaces].sort(
    (a, b) => Number(Boolean(b.archivedAt)) - Number(Boolean(a.archivedAt)),
  );
  for (const record of ordered) {
    byId.set(record.workspaceId, record);
    byCwd.set(normalizeCwd(record.cwd), record);
  }
  return { byId, byCwd };
}

/** The workspace an agent belongs to: by id when the record still exists, else by directory. */
export function resolveWorkspace(record: AgentRecord, lookup: WorkspaceLookup): WorkspaceRecord | null {
  if (record.workspaceId) {
    return lookup.byId.get(record.workspaceId) ?? null;
  }
  return lookup.byCwd.get(normalizeCwd(record.cwd)) ?? null;
}

export async function buildCensus(options: { fresh?: boolean } = {}): Promise<RpcOutput<typeof listHistory>> {
  const { workspaces: workspaceRecords, projects: projectRecords, agents: agentRecords, incomplete } =
    await loadCensusRecords(options);
  const lookup = buildWorkspaceLookup(workspaceRecords);

  const agents = await mapWithConcurrency(agentRecords, RESOLVE_CONCURRENCY, async (record) => {
    const workspaceId = resolveWorkspace(record, lookup)?.workspaceId ?? null;
    const summary: AgentSummary = {
      id: record.id,
      workspaceId,
      provider: record.provider,
      title: record.title ?? null,
      status: normalizeStatus(record.status),
      archivedAt: record.archivedAt ?? null,
      createdAt: record.createdAt,
      lastActivityAt: record.lastActivityAt ?? record.updatedAt ?? null,
      model: record.model ?? null,
      transcript: await transcriptAvailability(record),
    };
    return summary;
  });

  return {
    projects: projectRecords satisfies ProjectSummary[],
    workspaces: workspaceRecords.map(toWorkspaceSummary),
    agents,
    generatedAt: new Date().toISOString(),
    ...(incomplete ? { incomplete } : {}),
  };
}
