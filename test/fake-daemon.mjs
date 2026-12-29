import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * The part of Paseo's client API the plugin lists with, answering from records a test wrote under
 * `$PASEO_HOME/daemon`. Paseo's own `agents/` and `projects/` files do not exist, as on 0.23.
 * Shapes and rules follow Paseo 0.22.4 and 0.23.0: pages of at most 200, archived workspaces only as
 * their agents' placement, no `previousSessions`, no internal agents. Chats and workspaces without a
 * project are left out unless the client said it knows them (`projectless`).
 */
const list = async (path) => {
  try { return JSON.parse(await readFile(path, "utf8")); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
};

const updatedAt = (record) => record.lastActivityAt ?? record.updatedAt ?? record.createdAt;

async function agentRecords(root) {
  const records = [];
  for (const bucket of await readdir(join(root, "agents")).catch(() => [])) {
    for (const name of await readdir(join(root, "agents", bucket))) records.push(JSON.parse(await readFile(join(root, "agents", bucket, name), "utf8")));
  }
  return records;
}

function page(entries, { limit = 200, cursor } = {}) {
  if (limit > 200) throw new Error("page.limit is at most 200");
  const start = cursor ? Number(cursor) : 0, end = start + limit;
  const hasMore = end < entries.length;
  return { requestId: "r", entries: entries.slice(start, end), pageInfo: { hasMore, nextCursor: hasMore ? String(end) : null, prevCursor: cursor ?? null } };
}

export function fakeDaemon({ pageSize = 200, before = () => {}, projectless = false } = {}) {
  const root = () => join(process.env.PASEO_HOME, "daemon");
  const projectsOf = () => list(join(root(), "projects", "projects.json"));
  const workspacesOf = () => list(join(root(), "projects", "workspaces.json"));
  const sized = (request) => ({ ...request, limit: Math.min(request?.limit ?? 200, pageSize) });
  const chats = async (options, shown = () => true) => {
        const updated = options.sort?.[0]?.key === "updated_at";
        const [records, workspaces, projects] = await Promise.all([agentRecords(root()), workspacesOf(), projectsOf()]);
        const entries = records
          .filter((record) => shown(record) && !record.internal && (options.filter?.includeArchived || !record.archivedAt) && (options.filter?.includeBackground || !record.background))
          .filter((record) => projectless || workspaces.find((candidate) => candidate.workspaceId === record.workspaceId)?.projectId !== null)
          .sort((a, b) => updated ? updatedAt(b).localeCompare(updatedAt(a)) || a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
          .map((record) => {
            const workspace = workspaces.find((candidate) => candidate.workspaceId === record.workspaceId);
            const project = projects.find((candidate) => candidate.projectId === workspace?.projectId);
            return {
              agent: {
                id: record.id, provider: record.provider, cwd: record.cwd, workspaceId: record.workspaceId,
                model: record.config?.model ?? null, createdAt: record.createdAt, updatedAt: updatedAt(record),
                status: record.lastStatus ?? "closed", title: record.title ?? null, labels: record.labels ?? {}, archivedAt: record.archivedAt ?? null,
                persistence: record.providerUnavailable ? null : record.persistence ?? null,
                ...(record.providerUnavailable ? { providerUnavailable: true } : {}),
              },
              project: workspace?.projectId === null ? null : workspace && {
                projectKey: workspace.projectId ?? "p0", projectName: project?.customName ?? project?.displayName ?? "fixture",
                workspaceName: workspace.title ?? workspace.branch ?? "fixture",
                checkout: { cwd: workspace.cwd, isGit: true, currentBranch: workspace.branch ?? null, remoteUrl: null, worktreeRoot: workspace.cwd, isPaseoOwnedWorktree: false, mainRepoRoot: project?.rootPath ?? null },
              },
            };
          });
        return page(entries, sized(options.page));
  };
  return {
    agents: { async list(options = {}) { await before("agents", options); return chats(options, (record) => !record.providerUnavailable); } },
    /** The client's history request: archived chats and those of a provider that isn't installed included. */
    async history(options = {}) { await before("history", options); return chats({ ...options, filter: { includeArchived: true, ...options.filter } }); },
    workspaces: {
      async list(options = {}) {
        await before("workspaces", options);
        const projects = await projectsOf();
        return page((await workspacesOf()).filter((record) => !record.archivedAt && (projectless || record.projectId !== null)).map((record) => {
          const project = projects.find((candidate) => candidate.projectId === record.projectId);
          return {
            id: record.workspaceId, projectId: record.projectId ?? null, projectDisplayName: project?.displayName ?? null, projectRootPath: project?.rootPath ?? null,
            workspaceDirectory: record.cwd, projectKind: "git", workspaceKind: "worktree", name: record.title ?? record.branch ?? "fixture", title: record.title ?? null,
            branch: record.branch ?? null, pinnedAt: null, labels: record.labels ?? [], status: "done", activityAt: null, createdAt: record.createdAt,
          };
        }), sized(options.page));
      },
    },
    projects: {
      async list() {
        await before("projects", {});
        return { requestId: "r", projects: (await projectsOf()).filter((record) => !record.archivedAt).map((record) => ({
          projectId: record.projectId, projectDisplayName: record.customName ?? record.displayName, projectCustomName: record.customName ?? null, projectRootPath: record.rootPath, projectKind: "git",
        })) };
      },
    },
  };
}
