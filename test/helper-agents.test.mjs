import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
async function load(entry) {
  const built = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"] });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

test("helper agents are hidden by default and shown again when the setting is off", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-helper-test-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = join(root, "paseo");
  const agent = async (id, extra) => {
    const dir = join(process.env.PASEO_HOME, "agents", "bucket");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.json`), JSON.stringify({ id, provider: "claude", cwd: "/fixture", createdAt: "2026-10-01T00:00:00Z", ...extra }));
  };
  try {
    await agent("real", { title: "Real work" });
    await agent("herald", { title: "Herald summary", labels: { "herald.role": "summarizer", "paseo.parent-agent-id": "real" } });
    await agent("other-role", { title: "Other", labels: { "herald.role": "reviewer" } });
    await agent("internal", { internal: true });
    const census = await load("server/census.ts");
    const ids = async () => (await census.loadAgentRecords()).map((record) => record.id).sort();
    assert.deepEqual(await ids(), ["other-role", "real"]);
    census.setHideHelperAgents(false);
    assert.deepEqual(await ids(), ["herald", "other-role", "real"]);
    census.setHideHelperAgents(true);
    assert.deepEqual(await ids(), ["other-role", "real"]);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("the saved setting and later changes reach the history list, and unload releases the listener", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-helper-wiring-test-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = join(root, "paseo");
  const listeners = new Set();
  let cleanup;
  try {
    const dir = join(process.env.PASEO_HOME, "agents", "bucket");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "herald.json"), JSON.stringify({ id: "herald", provider: "claude", cwd: "/fixture", createdAt: "2026-10-01T00:00:00Z", labels: { "herald.role": "summarizer" } }));
    const handlers = new Map();
    const server = await load("index.server.ts");
    const state = (hideHelperAgents) => ({ status: "ready", revision: "fixture", values: { showSidebar: true, hideHelperAgents } });
    cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
      read: async () => state(false),
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
    const count = async () => (await handlers.get("agents-history.list").callback({}, {})).agents.length;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await count(), 1, "the saved preference applies on load");
    for (const listener of listeners) listener(state(true));
    assert.equal(await count(), 0);
    for (const listener of listeners) listener({ status: "invalid", error: "fixture" });
    assert.equal(await count(), 0, "an invalid document keeps the last valid value");
    await cleanup();
    cleanup = undefined;
    assert.equal(listeners.size, 0);
  } finally {
    await cleanup?.();
    if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});
