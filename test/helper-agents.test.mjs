import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
async function load(entry) {
  const built = await build({ stdin: { contents: `export * from "./${entry}"; import * as all from "./${entry}"; export default all.default; export { connectDaemon } from "./server/daemon";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"] });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

const SUMMARIZER = { "herald.role": "summarizer" };
const KEYS = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB"];

/** Every directory a provider or Paseo reads is inside one temporary root. */
async function isolated(run) {
  const root = await mkdtemp(join(tmpdir(), "paseo-helper-test-"));
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.CODEX_HOME = join(root, "codex");
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
  const agent = async (id, extra) => {
    const dir = join(process.env.PASEO_HOME, "daemon", "agents", "bucket");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.json`), JSON.stringify({ id, provider: "claude", cwd: "/fixture", createdAt: "2026-10-01T00:00:00Z", ...extra }));
  };
  const transcript = async (sessionId, text) => {
    const dir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
  };
  try {
    await run({ agent, transcript });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}

const state = (hideHelperAgents) => ({ status: "ready", revision: "fixture", values: { showSidebar: true, hideHelperAgents } });

/** The server entry against a fake host whose settings the test drives. */
async function start(read) {
  const listeners = new Set();
  const handlers = new Map();
  const server = await load("index.server.ts");
  const cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
    read,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
  const invoke = async (name, input) => {
    const { contract, callback } = handlers.get(name);
    return contract.output.parse(await callback(contract.input.parse(input), { paseo: fakeDaemon() }));
  };
  const push = (next) => { for (const listener of listeners) listener(next); };
  const listed = async () => (await invoke("agents-history.list", {})).agents.map((agent) => agent.id).sort();
  return { cleanup, invoke, push, listed, listeners };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("helper agents are hidden by default and shown again when the setting is off", () => isolated(async ({ agent }) => {
  await agent("real", { title: "Real work" });
  await agent("herald", { title: "Herald summary", labels: { ...SUMMARIZER, "paseo.parent-agent-id": "real" } });
  await agent("other-role", { title: "Other", labels: { "herald.role": "reviewer" } });
  await agent("null-labels", { title: "No labels", labels: null });
  await agent("internal", { internal: true });
  const census = await load("server/census.ts");
  census.connectDaemon(fakeDaemon());
  const ids = async (options) => (await census.loadAgentRecords(options)).map((record) => record.id).sort();
  const visible = ["null-labels", "other-role", "real"];
  const all = ["herald", ...visible];
  assert.deepEqual(await ids(), visible, "a record with null labels is kept");
  assert.deepEqual(await ids({ includeHelpers: true }), all, "the index reads helpers too, never internal agents");
  assert.equal(census.setHideHelperAgents(false), true);
  assert.equal(census.setHideHelperAgents(false), false, "an unchanged setting is not a change");
  assert.deepEqual(await ids(), all);
  assert.equal(census.setHideHelperAgents(true), true);
  assert.deepEqual(await ids(), visible);
  census.setHideHelperAgents(false);
  census.clearCensusCaches();
  assert.deepEqual(await ids(), visible, "clearing the caches restores the default");
}));

test("the saved setting and later changes reach the history list, and unload releases the listener", () => isolated(async ({ agent }) => {
  await agent("herald", { labels: SUMMARIZER });
  const host = await start(async () => state(false));
  try {
    await settle();
    assert.deepEqual(await host.listed(), ["herald"], "the saved preference applies on load");
    host.push(state(true));
    assert.deepEqual(await host.listed(), []);
    host.push({ status: "invalid", error: "fixture" });
    assert.deepEqual(await host.listed(), [], "an invalid document keeps the last valid value");
    host.push(state(false));
    host.push({ status: "ready", revision: "fixture", values: { showSidebar: true } });
    assert.deepEqual(await host.listed(), [], "a missing value means the default, hidden");
    host.push(state("no"));
    assert.deepEqual(await host.listed(), [], "a value that is not a boolean is ignored");
  } finally {
    await host.cleanup();
  }
  assert.equal(host.listeners.size, 0);
}));

test("a settings read that resolves after unload does not apply", () => isolated(async ({ agent }) => {
  await agent("herald", { labels: SUMMARIZER });
  let resolveRead;
  const host = await start(() => new Promise((resolve) => { resolveRead = resolve; }));
  await host.cleanup();
  resolveRead(state(false));
  await settle();
  assert.deepEqual(await host.listed(), []);
}));

test("toggling the helper filter changes grep and ranked search at once, in both directions", () => isolated(async ({ agent, transcript }) => {
  for (const [id, labels] of [["real", {}], ["herald", SUMMARIZER]]) {
    await agent(id, { labels, persistence: { sessionId: id } });
    await transcript(id, `zebra needle from ${id}`);
  }
  const host = await start(async () => state(true));
  const search = async (mode, agentIds = ["real", "herald"]) => {
    const result = await host.invoke("agents-history.search", { query: "zebra needle", mode, agentIds });
    assert.equal(result.error, undefined);
    return { mode: result.mode, matches: result.matches.map((match) => match.agentId).sort(), unsearchable: result.unsearchableAgents };
  };
  const status = () => host.invoke("agents-history.index-status", {});
  const both = async (matches, unsearchable) => {
    for (const mode of ["regex", "ranked"]) assert.deepEqual(await search(mode), { mode, matches, unsearchable });
  };
  try {
    await settle();
    assert.deepEqual((await search("regex")).matches, ["real"]);
    host.push(state(false));
    assert.deepEqual((await search("regex")).matches, ["herald", "real"]);
    host.push(state(true));
    assert.deepEqual((await search("regex")).matches, ["real"]);
    assert.equal(existsSync(process.env.PASEO_AGENTS_HISTORY_DB), false, "changing the setting never creates an index");

    // The first ranked search builds the index while the helper is hidden.
    await search("ranked");
    let synced = false;
    for (let attempt = 0; attempt < 200 && !synced; attempt++) {
      const current = await status();
      synced = Boolean(current.lastRunAt) && current.state === "idle" && !current.stale;
      if (!synced) await delay(50);
    }
    assert.ok(synced, "the index did not settle");
    await both(["real"], ["herald"]);
    host.push(state(true));
    assert.equal((await status()).stale, false, "an unchanged setting leaves the index current");

    host.push(state(false));
    assert.equal((await status()).stale, true, "a change marks the index stale");
    await both(["herald", "real"], []);
    host.push(state(true));
    await both(["real"], ["herald"]);
    assert.deepEqual(await search("ranked", ["herald"]), { mode: "ranked", matches: [], unsearchable: ["herald"] }, "naming a hidden helper does not reveal it");
  } finally {
    await host.cleanup();
  }
}));
