import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { appendFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
async function load(entry) {
  const built = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"] });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

test("literal and regex searches find active, archived, Codex, and Claude subagent transcripts", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-search-test-"));
  const previous = Object.fromEntries(["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].map((key) => [key, process.env[key]]));
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.CODEX_HOME = join(root, "codex");
  const json = async (file, value) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, JSON.stringify(value)); };
  const line = async (file, value) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, JSON.stringify(value) + "\n"); };
  let cleanup;
  const settingsListeners = new Set();
  try {
    const ids = ["active", "archived", "codex", "missing"];
    for (const id of ids) await json(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", `${id}.json`), {
      id, provider: id === "codex" ? "codex" : "claude", cwd: "/fixture", workspaceId: "workspace-1",
      title: id, createdAt: "2026-10-01T00:00:00Z", lastStatus: "idle",
      ...(id === "archived" ? { archivedAt: "2026-10-02T00:00:00Z" } : {}),
      persistence: { sessionId: id, metadata: { credential: "MUST-NOT-RETURN" } },
    });
    await json(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", "no-session.json"), { id: "no-session", provider: "claude", cwd: "/fixture", createdAt: "2026-10-01T00:00:00Z", persistence: null });
    await json(join(process.env.PASEO_HOME, "daemon", "projects", "projects.json"), []);
    await json(join(process.env.PASEO_HOME, "daemon", "projects", "workspaces.json"), [{ workspaceId: "workspace-1", cwd: "/fixture" }]);
    const project = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    await line(join(project, "active.jsonl"), { type: "user", message: { role: "user", content: "literal a.b UNIQUE NEEDLE" } });
    await line(join(project, "archived.jsonl"), { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "unique needle in old session" }] } });
    await line(join(project, "active", "subagents", "agent-worker.jsonl"), { type: "assistant", message: { role: "assistant", content: "subagent-only needle" } });
    await line(join(process.env.CODEX_HOME, "archived_sessions", "rollout-2026-10-01T00-00-00-codex.jsonl"), { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "unique needle in Codex" }] } });

    const handlers = new Map();
    const server = await load("index.server.ts");
    cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
      read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }),
      subscribe(listener) { settingsListeners.add(listener); return () => settingsListeners.delete(listener); },
    }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
    assert.equal(settingsListeners.size, 2, "the settings feed and the helper filter each own one host listener");
    const invoke = async (name, input) => {
      const { contract, callback } = handlers.get(name);
      return contract.output.parse(await callback(contract.input.parse(input), { paseo: fakeDaemon() }));
    };
    const census = await invoke("agents-history.list", {});
    assert.equal(census.agents.length, 5);
    assert.equal(census.agents.find((agent) => agent.id === "no-session").transcript.reason, "no-session");
    assert.equal(census.agents.filter((agent) => agent.transcript.searchable).length, 3);
    assert.equal(census.agents.find((agent) => agent.id === "active").transcript.fileCount, 2);
    assert.ok(!JSON.stringify(census).includes("MUST-NOT-RETURN"));
    const input = { agentIds: ids, query: "unique needle", mode: "regex" };
    const literal = await invoke("agents-history.search", input);
    assert.equal(literal.error, undefined);
    assert.deepEqual(literal.matches.map((match) => match.agentId).sort(), ["active", "archived", "codex"]);
    assert.deepEqual(literal.unsearchableAgents, ["missing"]);
    const sensitive = await invoke("agents-history.search", { ...input, caseSensitive: true });
    assert.deepEqual(sensitive.matches.map((match) => match.agentId).sort(), ["archived", "codex"]);
    const punctuation = await invoke("agents-history.search", { ...input, query: "a.b" });
    assert.deepEqual(punctuation.matches.map((match) => match.agentId), ["active"]);
    const subagent = await invoke("agents-history.search", { ...input, query: "subagent-only" });
    assert.equal(subagent.matches[0].snippets[0].file, "subagent");
    const regex = await invoke("agents-history.search", { ...input, query: "unique.*Codex", regex: true });
    assert.deepEqual(regex.matches.map((match) => match.agentId), ["codex"]);
    const invalid = await invoke("agents-history.search", { ...input, query: "[", regex: true });
    assert.equal(invalid.error.code, "invalid-regex");
  } finally {
    await cleanup?.();
    assert.equal(settingsListeners.size, 0, "unload releases the settings listeners");
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test("more than 2,000 sessions are searched in bounded batches", async () => {
  const { searchAll } = await load("shared/search-all.ts");
  const ids = Array.from({ length: 4001 }, (_, index) => `session-${index}`);
  const batches = [];
  const result = await searchAll(async (input) => {
    batches.push(input.agentIds);
    return { matches: [], searchedAgents: input.agentIds.length, unsearchableAgents: [], durationMs: 1, outputTruncated: false };
  }, { query: "needle", mode: "regex", regex: false, caseSensitive: false, agentIds: ids, perAgentLimit: 3 });
  assert.deepEqual(batches.map((batch) => batch.length), [2000, 2000, 1]);
  assert.deepEqual(batches.flat(), ids);
  assert.equal(result.searchedAgents, 4001);
});

test("cancelled searches do not continue scanning subsequent batches", async () => {
  const { searchAll } = await load("shared/search-all.ts");
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(searchAll(async () => {
    calls += 1; controller.abort();
    return { matches: [], searchedAgents: 2000, unsearchableAgents: [], durationMs: 1, outputTruncated: false };
  }, { query: "needle", mode: "regex", regex: false, caseSensitive: false, agentIds: Array(4001).fill("id"), perAgentLimit: 3 }, controller.signal), /cancelled/);
  assert.equal(calls, 1);
});

test("hiding is reversible, registrations do not duplicate, and late reads cannot undo cleanup", async () => {
  const { sidebarVisibility } = await load("client/sidebar-visibility.ts");
  let registered = 0, removed = 0;
  const sidebar = sidebarVisibility(() => { registered += 1; return () => { removed += 1; }; });
  sidebar.set(false);
  assert.equal(registered, 0);
  sidebar.set(true); sidebar.set(true);
  assert.equal(registered, 1);
  sidebar.set(false); sidebar.set(false);
  assert.equal(removed, 1);
  sidebar.set(true);
  assert.equal(registered, 2);
  sidebar.dispose(); sidebar.dispose(); sidebar.set(true);
  assert.equal(registered, 2);
  assert.equal(removed, 2);
});

test("sidebar routes exist at installation mount and an old read cannot undo a saved toggle", async () => {
  const externals = ["@getpaseo/plugin", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "@tanstack/react-query", "react", "react/jsx-runtime", "react-native", "zod"];
  const built = await build({ entryPoints: ["index.client.tsx"], bundle: true, write: false, platform: "node", format: "cjs", external: externals });
  let resolveRead;
  const pending = new Promise((resolve) => { resolveRead = resolve; });
  const modules = {
    "@getpaseo/plugin": require("@getpaseo/plugin"),
    zod: require("zod"),
    react: { memo: (component) => component, forwardRef: (render) => render, useEffect(effect) { effect(); }, useSyncExternalStore: (_subscribe, read) => read(), useState: (value) => [typeof value === "function" ? value() : value, () => {}], useRef: (value) => ({ current: value }), useCallback: (fn) => fn, useMemo: (fn) => fn(), useLayoutEffect() {} },
    "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "Fragment" },
    "react-native": { StyleSheet: { create: (styles) => styles, hairlineWidth: 1 }, Platform: { OS: "web" } },
    "@tanstack/react-query": { useQueryClient: () => ({ invalidateQueries: async () => {} }) },
    "@getpaseo/plugin/client": { useSettings: () => ({ status: "ready", values: { showSidebar: false }, revision: "new", saving: false }) },
    "@getpaseo/plugin/client/ui": {},
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)((id) => {
    if (!(id in modules)) throw new Error(`Unexpected client dependency: ${id}`);
    return modules[id];
  }, module, module.exports);
  let added = 0, removed = 0, settingsScreen;
  const commands = [], screens = [], slash = [], sources = [];
  const cleanup = module.exports.default({
    addScreen(value) { screens.push(value); return () => {}; },
    addSidebarHeaderItem() { added += 1; return () => { removed += 1; }; },
    addSettingsScreen(value) { settingsScreen = value; return () => {}; },
    addCommandCenterItem(value) { commands.push(value); return () => {}; },
    addSlashCommand(value) { slash.push(value); return () => {}; },
    addAttachmentSource(value) { sources.push(value); return () => {}; },
    addTimelineTransformer() { return () => {}; },
    addTimelineRenderer() { return () => {}; },
    openSettings() {},
    rpc(contract) { return contract.name === "transcript-search.host-identity" ? Promise.resolve({ serverId: "fixture-ui", protocol: 1 }) : pending; },
  });
  try {
    assert.equal(added, 1, "the host must see the sidebar route before its first render");
    assert.deepEqual(screens.map((screen) => [screen.id, screen.title]), [["search", "Transcript Search"]]);
    settingsScreen.Component({ theme: { colors: {} } });
    assert.equal(removed, 1, "a saved hidden preference removes the sidebar immediately");
    resolveRead({ status: "ready", revision: "old", values: { showSidebar: true } });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(added, 1, "an older in-flight read must not re-register the hidden sidebar");
    let opened;
    commands.find((command) => command.id === "search-transcripts").onSelect({ openScreen(input) { opened = input; } });
    assert.deepEqual(opened, { screenId: "search" }, "the Command Center action remains usable while hidden");
    slash[0].onSubmit({ args: "  webhook retries ", openScreen(input) { opened = input; } });
    assert.deepEqual(opened, { screenId: "search", params: { q: "webhook retries" } }, "/recall opens the screen with the query");
    slash[0].onSubmit({ args: "retries", agent: { id: "agent-7" }, openScreen(input) { opened = input; } });
    assert.deepEqual(opened, { screenId: "search", params: { q: "retries", from: "agent-7" } }, "/recall names the session it was typed in, so a match can be attached back to it");
    assert.equal(sources[0].search.name, "transcript-search.attach-search");
  } finally { cleanup(); }
});

test("ranked search and history refreshes sync new transcript lines once the throttle interval elapses", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-sync-test-"));
  const keys = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.CODEX_HOME = join(root, "codex");
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
  const json = async (file, value) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, JSON.stringify(value)); };
  const transcriptPath = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture", "active.jsonl");
  const realNow = Date.now;
  let clockOffset = 0;
  Date.now = () => realNow() + clockOffset;
  let cleanup;
  try {
    await json(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", "active.json"), {
      id: "active", provider: "claude", cwd: "/fixture", workspaceId: "workspace-1",
      title: "Active", createdAt: "2026-10-01T00:00:00Z", lastStatus: "idle",
      persistence: { sessionId: "active" },
    });
    await json(join(process.env.PASEO_HOME, "daemon", "projects", "projects.json"), []);
    await json(join(process.env.PASEO_HOME, "daemon", "projects", "workspaces.json"), [{ workspaceId: "workspace-1", cwd: "/fixture" }]);
    await mkdir(join(transcriptPath, ".."), { recursive: true });
    await writeFile(transcriptPath, JSON.stringify({ type: "user", message: { role: "user", content: "initial alpaca turn" } }) + "\n");

    const handlers = new Map();
    const server = await load("index.server.ts");
    cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
      read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }),
      subscribe() { return () => {}; },
    }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
    const invoke = async (name, input) => {
      const { contract, callback } = handlers.get(name);
      return contract.output.parse(await callback(contract.input.parse(input), { paseo: fakeDaemon() }));
    };
    const waitSettled = async () => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const current = await invoke("agents-history.index-status", {});
        if (current.lastRunAt && current.state === "idle" && !current.stale) return current;
        await delay(25);
      }
      throw new Error("the index did not settle");
    };

    // Listing history before ranked search never opens or creates the index.
    await invoke("agents-history.list", {});
    assert.equal(existsSync(process.env.PASEO_AGENTS_HISTORY_DB), false);

    // Initial ranked search opens and builds the index.
    await invoke("agents-history.search", { query: "alpaca", mode: "ranked", agentIds: ["active"] });
    await waitSettled();

    // A follow-up search within the cooldown window stays idle and does not mark the index stale.
    const withinCooldown = await invoke("agents-history.search", { query: "alpaca", mode: "ranked", agentIds: ["active"] });
    assert.deepEqual(withinCooldown.matches.map((match) => match.agentId), ["active"]);
    assert.equal(withinCooldown.index?.stale, false);

    // Append a new turn and advance past the throttle interval: ranked search syncs and finds it on the first call.
    await appendFile(transcriptPath, JSON.stringify({ type: "assistant", message: { role: "assistant", content: "follow-up narwhal reply" } }) + "\n");
    clockOffset += 20_000;
    const afterSearchSync = await invoke("agents-history.search", { query: "narwhal", mode: "ranked", agentIds: ["active"] });
    assert.deepEqual(afterSearchSync.matches.map((match) => match.agentId), ["active"]);
    assert.equal(afterSearchSync.index?.stale, false);

    // Append another turn and advance again: refreshing history refreshes the open index before the user searches.
    await appendFile(transcriptPath, JSON.stringify({ type: "assistant", message: { role: "assistant", content: "later quokka reply" } }) + "\n");
    clockOffset += 20_000;
    await invoke("agents-history.list", {});
    await waitSettled();
    const afterListSync = await invoke("agents-history.search", { query: "quokka", mode: "ranked", agentIds: ["active"] });
    assert.deepEqual(afterListSync.matches.map((match) => match.agentId), ["active"]);
  } finally {
    Date.now = realNow;
    await cleanup?.();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
