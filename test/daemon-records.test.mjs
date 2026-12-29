import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const KEYS = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB"];
let bundle;

/** A loaded plugin. Paseo 0.23 also gives the entry a client and closes a call's client after the call. */
async function start(version, daemon) {
  bundle ??= (await build({ entryPoints: ["index.server.ts"], bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"] })).outputFiles[0].text;
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle)(require, module, module.exports);
  const handlers = new Map();
  const cleanup = module.exports.default({
    ...(version === "0.23.0" ? { paseo: daemon } : {}),
    before() { return () => {}; },
    registerSettings() { return { read: async () => ({ status: "ready", revision: "r", values: {} }), subscribe() { return () => {}; } }; },
    handle(contract, callback) { handlers.set(contract.name, { contract, callback }); },
  });
  const forCall = () => {
    if (version !== "0.23.0") return { paseo: daemon, close() {} };
    let open = true;
    const guard = (group) => ({ list: async (options) => { if (!open) throw new Error("This call has ended."); return daemon[group].list(options); } });
    return { paseo: { agents: { ...guard("agents"), ref: daemon.agents.ref }, workspaces: guard("workspaces"), projects: guard("projects") }, close() { open = false; } };
  };
  const invoke = async (name, input = {}) => {
    const { contract, callback } = handlers.get(name);
    const call = forCall();
    try { return contract.output.parse(await callback(contract.input.parse(input), { paseo: call.paseo })); } finally { call.close(); }
  };
  /** Asks for a sync and waits until it ran. */
  const sync = async () => {
    await invoke("agents-history.search", { query: "quince", mode: "ranked", agentIds: ["a1"] }).catch(() => undefined);
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = await invoke("agents-history.index-status");
      if (status.lastRunAt && status.state === "idle") return status;
      await delay(20);
    }
    throw new Error("the index did not settle");
  };
  const found = async (query, agentIds) => (await invoke("agents-history.search", { query, mode: "ranked", agentIds })).matches.map((match) => match.agentId).sort();
  return { cleanup, invoke, sync, found };
}

async function isolated(run, extraWorkspaces = []) {
  const root = await mkdtemp(join(tmpdir(), "paseo-daemon-records-"));
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.CODEX_HOME = join(root, "codex");
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "search.sqlite");
  const json = async (path, value) => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, JSON.stringify(value)); };
  const record = (id, extra) => ({ id, provider: "claude", cwd: "/fixture", workspaceId: "w1", title: id, createdAt: "2026-10-01T00:00:00Z", persistence: { sessionId: id }, ...extra });
  const paths = {
    listed: (id) => join(process.env.PASEO_HOME, "daemon", "agents", "bucket", `${id}.json`),
    transcript: (id) => join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture", `${id}.jsonl`),
  };
  const agent = async (id, extra) => {
    await json(paths.listed(id), record(id, extra));
    // What Paseo before 0.23 also kept on disk.
    await json(join(process.env.PASEO_HOME, "agents", "bucket", `${id}.json`), record(id, extra));
    await json(paths.transcript(id), 0);
    await writeFile(paths.transcript(id), `${JSON.stringify({ type: "user", message: { role: "user", content: `quince note from ${id}` } })}\n`);
  };
  const workspaces = [{ workspaceId: "w1", projectId: "p1", cwd: "/fixture", title: "Jam", branch: "feat/jam" }, { workspaceId: "w2", projectId: "p1", cwd: "/old", title: "Old jam", branch: "feat/old", archivedAt: "2026-10-02T00:00:00Z" }, ...extraWorkspaces];
  const projects = [{ projectId: "p1", rootPath: "/fixture", displayName: "orchard" }];
  for (const at of [join(process.env.PASEO_HOME, "daemon", "projects"), join(process.env.PASEO_HOME, "projects")]) {
    await json(join(at, "workspaces.json"), workspaces);
    await json(join(at, "projects.json"), projects);
  }
  /** What the first start of Paseo 0.23 does to the files. */
  const migrate = async () => {
    await rename(join(process.env.PASEO_HOME, "agents"), join(process.env.PASEO_HOME, "agents.migrated"));
    await rename(join(process.env.PASEO_HOME, "projects", "workspaces.json"), join(process.env.PASEO_HOME, "projects", "workspaces.json.migrated"));
  };
  const rows = () => {
    const db = new DatabaseSync(process.env.PASEO_AGENTS_HISTORY_DB, { readOnly: true });
    try { return { files: db.prepare("SELECT agent_id FROM files ORDER BY agent_id").all().map((row) => row.agent_id), agents: db.prepare("SELECT id FROM agents ORDER BY id").all().map((row) => row.id) }; } finally { db.close(); }
  };
  try {
    await run({ root, agent, paths, migrate, rows });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs a plugin until its first sync is over, then unloads it. */
async function once(version, daemon, check = () => {}) {
  const plugin = await start(version, daemon);
  try { const status = await plugin.sync(); await check(plugin, status); return status; } finally { await plugin.cleanup(); }
}

/**
 * Runs the plugin the way Paseo does: from a file inside its server package, next to the client that
 * package uses. `connect` stands in for that client's connection and gets the endpoint and the options.
 */
async function insidePaseo(root, connect, run, { ownerEndpoint = "/run/owner.sock", caps = { projectlessWorkspaces: "projectless_workspaces" } } = {}) {
  const at = join(root, "node_modules", "@getpaseo");
  const module = async (name, exports, source) => {
    await mkdir(join(at, name), { recursive: true });
    await writeFile(join(at, name, "package.json"), JSON.stringify({ name: `@getpaseo/${name}`, version: "0.0.0", exports }));
    await writeFile(join(at, name, "index.js"), source);
  };
  await module("server", { "./daemon-files": "./index.js" }, "exports.readDaemonInstance = (home) => globalThis.fakePaseo.instance(home);");
  await module("client", { ".": "./index.js", "./node": "./index.js" }, "exports.createHostClient = (...args) => globalThis.fakePaseo.client(...args); exports.createPaseoApi = (client) => client.api;");
  await module("protocol", { "./client-capabilities": "./index.js" }, "exports.CLIENT_CAPS = globalThis.fakePaseo.caps;");
  const entry = join(at, "server", "plugin-process.js");
  await writeFile(entry, "");
  const state = { opened: 0, closed: 0 };
  const argv = process.argv[1];
  process.argv[1] = entry;
  globalThis.fakePaseo = {
    caps,
    instance: async (home) => { assert.equal(home, process.env.PASEO_HOME); return { listen: "127.0.0.1:1", ...(ownerEndpoint ? { ownerEndpoint } : {}) }; },
    client(endpoint, options) {
      assert.equal(endpoint, "/run/owner.sock");
      const api = connect(options);
      return { api, fetchAgentHistory: (request) => api.history(request), async connect() { state.opened++; if (state.refuse) throw new Error("connection refused"); }, async close() { state.closed++; } };
    },
  };
  try { await run(state); } finally { process.argv[1] = argv; delete globalThis.fakePaseo; }
}

const both = { files: ["a1", "a2"], agents: ["a1", "a2"] };

for (const version of ["0.22.4", "0.23.0"]) {
  test(`${version}: the index survives Paseo moving its records out of the files`, () => isolated(async ({ agent, migrate, rows }) => {
    await agent("a1");
    await agent("a2", { archivedAt: "2026-10-03T00:00:00Z", workspaceId: "w2" });
    await once(version, fakeDaemon());
    assert.deepEqual(rows(), both);
    await migrate();
    await once(version, fakeDaemon(), async (plugin) => {
      assert.deepEqual(rows(), both, "no row is lost");
      assert.deepEqual(await plugin.found("quince", ["a1", "a2"]), ["a1", "a2"]);
      const { agents, workspaces, projects } = await plugin.invoke("agents-history.list");
      assert.deepEqual(agents.map(({ id, workspaceId }) => [id, workspaceId]), [["a1", "w1"], ["a2", "w2"]]);
      assert.deepEqual(workspaces.map(({ workspaceId, displayName, branch, archivedAt }) => [workspaceId, displayName, branch, Boolean(archivedAt)]), [["w1", "Jam", "feat/jam", false], ["w2", "Old jam", "feat/old", true]]);
      assert.deepEqual(projects.map(({ projectId, displayName, archivedAt }) => [projectId, displayName, archivedAt]), [["p1", "orchard", null]]);
    });
  }));

  test(`${version}: an empty, failed or cut-short list keeps the index and says so`, () => isolated(async ({ agent, migrate, rows }) => {
    await agent("a1");
    await agent("a2");
    await once(version, fakeDaemon());
    await migrate();
    const empty = { ...fakeDaemon(), agents: { list: async () => ({ requestId: "r", entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };
    const failed = fakeDaemon({ pageSize: 1, before(what, options) { if (what === "agents" && options.page.cursor) throw new Error("daemon went away"); } });
    const real = fakeDaemon({ pageSize: 1 });
    const cut = { ...real, agents: { async list(options) { const page = await real.agents.list(options); return { ...page, pageInfo: { ...page.pageInfo, nextCursor: null } }; } } };
    for (const [daemon, error] of [[empty, /listed no sessions/], [failed, /daemon went away/], [cut, /whole list of chats/]]) {
      const status = await once(version, daemon, async (plugin) => {
        if (daemon !== empty) await assert.rejects(plugin.invoke("agents-history.list"), error, "the screen is told, not shown an empty history");
      });
      assert.match(status.lastError ?? "", error);
      assert.deepEqual(rows(), both);
    }
    const status = await once(version, real);
    assert.equal(status.lastError, null, "every page is read");
    assert.deepEqual(rows(), both);
  }));

  test(`${version}: a session Paseo stops listing keeps its text until the transcript is gone`, () => isolated(async ({ agent, paths, migrate, rows }) => {
    await agent("a1");
    await agent("a2");
    await once(version, fakeDaemon());
    await migrate();
    await rm(paths.listed("a2"));
    await once(version, fakeDaemon(), async (plugin) => {
      assert.deepEqual(rows(), both);
      assert.deepEqual(await plugin.found("quince", ["a1", "a2"]), ["a1"], "an unlisted session is not searchable");
    });
    await rm(paths.transcript("a2"));
    await once(version, fakeDaemon());
    assert.deepEqual(rows(), { files: ["a1"], agents: ["a1"] });
  }));

  test(`${version}: a chat whose provider is switched off keeps its text`, () => isolated(async ({ agent, migrate, rows }) => {
    await agent("a1");
    await agent("a2");
    await once(version, fakeDaemon());
    await migrate();
    await agent("a2", { providerUnavailable: true });
    await once(version, fakeDaemon());
    assert.deepEqual(rows(), both);
  }));
}

for (const version of ["0.22.4", "0.23.0"]) {
  test(`${version}: chats without a project are listed, searchable and restorable`, () => isolated(async ({ root, agent, rows }) => {
    const [a1, a2, a3, missing] = [1, 2, 3, 9].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    await agent(a1);
    await agent(a2, { workspaceId: "w3", cwd: "/loose" });
    await agent(a3, { workspaceId: "w4", cwd: "/gone", archivedAt: "2026-10-03T00:00:00Z" });
    const reloaded = [];
    // The client Paseo hands a plugin can't say that it knows chats without a project, so it doesn't find them by ID either.
    const plain = fakeDaemon();
    plain.agents.ref = (id) => ({ refresh: async () => null, reload: async () => { reloaded.push(id); return null; } });
    await insidePaseo(root, (options) => fakeDaemon({ projectless: options.capabilities?.projectless_workspaces === true }), async (state) => {
      await once(version, plain, async (plugin) => {
        assert.deepEqual(rows().agents, [a1, a2, a3]);
        assert.deepEqual(await plugin.found("quince", [a1, a2, a3]), [a1, a2, a3]);
        const { agents, workspaces } = await plugin.invoke("agents-history.list");
        assert.deepEqual(agents.map(({ id, workspaceId }) => [id, workspaceId]), [[a1, "w1"], [a2, "w3"], [a3, null]]);
        assert.deepEqual(workspaces.filter(({ projectId }) => projectId === null).map(({ workspaceId, displayName }) => [workspaceId, displayName]), [["w3", "Loose"]]);
        await plugin.invoke("agents-history.restore-agent", { agentId: a3 });
        await plugin.invoke("agents-history.restore-agent", { agentId: a2 });
        await assert.rejects(plugin.invoke("agents-history.restore-agent", { agentId: missing }), /no longer exists/);
        assert.deepEqual(reloaded, [a3], "only the archived one is reloaded");
        assert.equal((await plugin.invoke("agents-history.list")).incomplete, undefined);
        assert.match((await plugin.invoke("transcript-search.excerpt", { agentId: missing })).error, /no longer on this host/);
      });
      assert.ok(state.opened > 0);
      assert.equal(state.closed, state.opened, "no connection is left open");
      // Without its own connection the plugin still lists what Paseo's client gives it, and forgets nothing.
      state.refuse = true;
      await once(version, plain, async (plugin, status) => {
        assert.equal(status.lastError, null);
        assert.deepEqual(rows(), { files: [a1, a2, a3], agents: [a1, a2, a3] });
        const history = await plugin.invoke("agents-history.list");
        assert.deepEqual(history.agents.map(({ id }) => id), [a1]);
        assert.match(history.incomplete ?? "", /connection refused/, "a list without them says so");
        // A chat this list lacks may well exist: no lookup by ID may answer that it's gone.
        const unknown = /couldn't look up this session.*connection refused/i;
        await assert.rejects(plugin.invoke("agents-history.restore-agent", { agentId: a3 }), unknown);
        await assert.rejects(plugin.invoke("transcript-search.excerpt", { agentId: a2 }), unknown);
        await assert.rejects(plugin.invoke("transcript-search.attach-item", { agentId: a2 }), unknown);
        assert.equal((await plugin.invoke("transcript-search.excerpt", { agentId: a1 })).error, undefined);
        assert.deepEqual(reloaded, [a3]);
      });
      assert.equal(state.closed, state.opened);
    });
  }, [{ workspaceId: "w3", projectId: null, cwd: "/loose", title: "Loose" }, { workspaceId: "w4", projectId: null, cwd: "/gone", title: "Gone", archivedAt: "2026-10-03T00:00:00Z" }]));

  test(`${version}: a list that fails on the plugin's own connection is an error, not a shorter list`, () => isolated(async ({ root, agent, rows }) => {
    await agent("a1");
    await agent("a2");
    await once(version, fakeDaemon());
    await insidePaseo(root, () => fakeDaemon({ before(what) { if (what === "history") throw new Error("daemon went away"); } }), async (state) => {
      const status = await once(version, fakeDaemon());
      assert.match(status.lastError ?? "", /daemon went away/);
      assert.deepEqual(rows(), both);
      assert.equal(state.closed, state.opened);
    });
  }));
}

test("after the first listing only chats that changed since are read again", () => isolated(async ({ root, agent, paths }) => {
  const now = () => new Date().toISOString();
  const ids = Array.from({ length: 90 }, (_, n) => `a${String(n).padStart(3, "0")}`);
  for (const [n, id] of ids.entries()) await agent(id, { createdAt: new Date(Date.UTC(2026, 9, 1) + n * 60_000).toISOString(), ...(n % 2 ? { archivedAt: "2026-10-03T00:00:00Z" } : {}) });
  const requests = [];
  let fail = false;
  const daemon = fakeDaemon({ projectless: true, pageSize: 40, before(what, options) {
    if (what === "agents") throw new Error("the costly list must not be used");
    if (what !== "history") return;
    if (fail) throw new Error("daemon went away");
    requests.push(options);
  } });
  await insidePaseo(root, () => daemon, async () => {
    const plugin = await start("0.23.0", daemon);
    const clock = Date.now;
    try {
      const listed = async () => { requests.length = 0; return new Map((await plugin.invoke("agents-history.list")).agents.map((entry) => [entry.id, entry])); };
      assert.deepEqual([...(await listed()).keys()].sort(), ids);
      assert.deepEqual(requests.map(({ sort }) => sort[0].key), ["created_at", "created_at", "created_at"]);
      assert.equal((await listed()).size, ids.length);
      assert.deepEqual(requests.map(({ sort, page }) => [sort[0].key, page.limit]), [["updated_at", 50]], "nothing changed: one short page");

      await agent("a000", { archivedAt: now(), updatedAt: now() });
      await agent("a001", { updatedAt: now(), title: "Renamed" });
      await agent("b-archived", { createdAt: now(), updatedAt: now(), archivedAt: now() });
      const changed = await listed();
      assert.equal(requests.length, 1);
      assert.ok(changed.get("a000").archivedAt, "archived since");
      assert.deepEqual([changed.get("a001").archivedAt, changed.get("a001").title], [null, "Renamed"], "restored and renamed since");
      assert.ok(changed.has("b-archived"), "created and archived between two listings");
      assert.equal(changed.size, ids.length + 1);

      await agent("a003", { providerUnavailable: true, updatedAt: now() });
      await agent("a004", { providerUnavailable: true, archivedAt: now(), updatedAt: now() });
      const fewer = await listed();
      assert.deepEqual([fewer.has("a003"), fewer.has("a004"), fewer.size], [false, false, ids.length - 1], "chats of a provider that isn't installed stay hidden");
      await agent("a003", { updatedAt: now() });
      assert.ok((await listed()).has("a003"), "and come back with it");

      // A read that fails is an error, and the next one still sees what changed meanwhile.
      for (const id of ids.slice(20, 80)) await agent(id, { updatedAt: now(), title: "Busy" });
      fail = true;
      await assert.rejects(plugin.invoke("agents-history.list"), /daemon went away/);
      fail = false;
      const busy = await listed();
      assert.equal(ids.slice(20, 80).filter((id) => busy.get(id).title === "Busy").length, 60, "more changes than one page holds");
      assert.equal(requests.length, 2);

      // Deleting a chat moves no time, so the whole list is read again now and then.
      await rm(paths.listed("a002"));
      Date.now = () => clock() + 11 * 60_000;
      assert.equal((await listed()).has("a002"), false);
      assert.equal(requests[0].sort[0].key, "created_at");
    } finally {
      Date.now = clock;
      await plugin.cleanup();
    }
  });
}));

for (const [paseo, caps, whole] of [["a Paseo that has chats without a project", undefined, false], ["an older Paseo", {}, true]]) {
  test(`without the daemon's address the list of ${paseo} is ${whole ? "whole" : "incomplete"}`, () => isolated(async ({ root, agent }) => {
    await agent("a1");
    await insidePaseo(root, () => { throw new Error("nothing to connect to"); }, async () => {
      await once("0.23.0", fakeDaemon(), async (plugin) => {
        const history = await plugin.invoke("agents-history.list");
        assert.deepEqual(history.agents.map(({ id }) => id), ["a1"]);
        assert.equal(history.incomplete === undefined, whole);
        const missing = plugin.invoke("transcript-search.excerpt", { agentId: "a2" });
        if (whole) assert.match((await missing).error, /no longer on this host/);
        else await assert.rejects(missing, /couldn't look up this session/i);
      });
    }, { ownerEndpoint: null, ...(caps ? { caps } : {}) });
  }));
}

test("a host with no chats yet lists an empty history", () => isolated(async () => {
  await once("0.23.0", fakeDaemon(), async (plugin, status) => {
    assert.equal(status.lastError, null);
    assert.deepEqual((await plugin.invoke("agents-history.list")).agents, []);
  });
}));
