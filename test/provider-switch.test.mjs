import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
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

// Paseo keeps one chat across a provider switch and lists only the session it is on now.
test("a chat that switched from Claude to Codex is searched, indexed and previewed in both halves", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-switch-test-"));
  const keys = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.CODEX_HOME = join(root, "codex");
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
  const write = async (file, lines) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n"); };
  let cleanup;
  try {
    const record = (provider, sessionId) => write(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", "switched.json"), [{
      id: "switched", provider, cwd: "/fixture", workspaceId: "workspace-1", title: "Orchard ledger",
      createdAt: "2026-10-01T00:00:00Z", lastStatus: "idle",
      persistence: { provider, sessionId, nativeHandle: sessionId, metadata: { credential: "MUST-NOT-RETURN" } },
    }]);
    await record("claude", "claude-1");
    await write(join(process.env.PASEO_HOME, "daemon", "projects", "projects.json"), [[]]);
    await write(join(process.env.PASEO_HOME, "daemon", "projects", "workspaces.json"), [[{ workspaceId: "workspace-1", cwd: "/fixture" }]]);
    const claudeFile = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture", "claude-1.jsonl");
    await write(claudeFile, [
      { type: "user", message: { role: "user", content: "Sketch the quince ledger" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "The quince ledger keeps one row per jar." }] } },
    ]);
    const providerHome = join(root, "provider-codex");
    await write(join(process.env.PASEO_HOME, "config.json"), [{
      agents: { providers: { codex: { env: { CODEX_HOME: providerHome } } } },
    }]);
    await write(join(providerHome, "sessions", "2026", "10", "01", "rollout-2026-10-01T00-00-00-thread-2.jsonl"), [
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Add the plum export" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "The plum export writes CSV." }] } },
    ]);

    let invoke;
    const start = async () => {
      await cleanup?.();
      const handlers = new Map();
      const server = await load("index.server.ts");
      cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
        read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }),
        subscribe() { return () => {}; },
      }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
      invoke = async (name, input) => { const { contract, callback } = handlers.get(name); return contract.output.parse(await callback(contract.input.parse(input), { paseo: fakeDaemon() })); };
    };
    const indexed = async () => {
      await invoke("agents-history.search", { query: "quince", mode: "ranked", agentIds: ["switched"] });
      for (let attempt = 0; ; attempt++) {
        const status = await invoke("agents-history.index-status", {});
        if (status.lastRunAt && status.state === "idle" && !status.stale) return;
        if (attempt > 200) throw new Error("the index did not settle");
        await delay(50);
      }
    };
    // Paseo names only the current session, so the index is what knows the half before the switch.
    await start();
    await indexed();
    await record("codex", "thread-2");
    await start();
    await indexed();

    const census = await invoke("agents-history.list", {});
    assert.equal(census.agents[0].transcript.fileCount, 2, "both provider sessions are this chat's transcript");
    assert.ok(!JSON.stringify(census).includes("MUST-NOT-RETURN"));

    const grep = async (query) => (await invoke("agents-history.search", { query, mode: "regex", agentIds: ["switched"] })).matches.flatMap((match) => match.snippets.map((snippet) => ({ agentId: match.agentId, role: snippet.role, fileName: snippet.fileName, text: snippet.before + snippet.match + snippet.after })));
    const before = await grep("quince ledger keeps");
    assert.deepEqual(before, [{ agentId: "switched", role: "assistant", fileName: "claude-1.jsonl", text: "The quince ledger keeps one row per jar." }], "the Claude half is found and parsed as Claude");
    const after = await grep("plum export writes");
    assert.deepEqual(after.map((hit) => [hit.agentId, hit.role]), [["switched", "assistant"]], "the Codex half is still found");

    const preview = await invoke("transcript-search.excerpt", { agentId: "switched", fileName: "claude-1.jsonl", lineNumber: 2, radius: 1 });
    assert.deepEqual(preview.messages.map((message) => [message.role, message.text]), [["user", "Sketch the quince ledger"], ["assistant", "The quince ledger keeps one row per jar."]]);
    const current = await invoke("transcript-search.excerpt", { agentId: "switched" });
    assert.ok(current.messages.some((message) => message.text === "The plum export writes CSV."), "without a file name the preview reads the session the chat is on now");

    const ranked = await invoke("agents-history.search", { query: "quince", mode: "ranked", agentIds: ["switched"] });
    assert.equal(ranked.mode, "ranked");
    const halves = (ranked.matches[0]?.snippets ?? []).map((snippet) => `${snippet.fileName} ${snippet.role}`).sort();
    assert.deepEqual(halves, ["claude-1.jsonl assistant", "claude-1.jsonl user"], "the index holds the Claude half, parsed as Claude");
    const codex = await invoke("agents-history.search", { query: "plum", mode: "ranked", agentIds: ["switched"] });
    assert.equal(codex.mode, "ranked");
    assert.equal(codex.matches[0]?.snippets.length, 2, "both messages in the provider home are indexed");

    // Back to the first provider in a new session: all three parts stay one chat.
    await write(join(claudeFile, "..", "claude-3.jsonl"), [{ type: "user", message: { role: "user", content: "Label the damson jars" } }]);
    await record("claude", "claude-3");
    await start();
    await indexed();
    const rejoined = await invoke("agents-history.list", {});
    assert.equal(rejoined.agents[0].transcript.fileCount, 3);
    assert.equal((await grep("quince ledger keeps")).length, 1);
    assert.equal((await grep("damson jars")).length, 1);
  } finally {
    await cleanup?.();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex transcript lookup uses the provider home, prefers it on duplicates, and falls back on malformed config", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-codex-home-test-"));
  const keys = ["PASEO_HOME", "CODEX_HOME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const paseoHome = join(root, "paseo");
  const providerHome = join(root, "provider-codex");
  const processHome = join(root, "process-codex");
  process.env.PASEO_HOME = paseoHome;
  process.env.CODEX_HOME = processHome;
  const rollout = (home, area, id) => join(home, area, "2026", "10", "01", `rollout-2026-10-01T00-00-00-${id}.jsonl`);
  const writeRollout = async (file, text) => {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }) + "\n");
  };
  let resolver;
  try {
    await mkdir(paseoHome, { recursive: true });
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({
      agents: { providers: { codex: { env: { CODEX_HOME: providerHome } } } },
    }));
    const providerLive = rollout(providerHome, "sessions", "thread-live");
    const providerArchived = rollout(providerHome, "archived_sessions", "thread-archived");
    const processDuplicate = rollout(processHome, "sessions", "thread-live");
    await writeRollout(providerLive, "the provider home copy");
    await writeRollout(providerArchived, "the archived provider home copy");
    await writeRollout(processDuplicate, "the process home duplicate");
    const processOnly = rollout(processHome, "archived_sessions", "thread-process-fallback");
    await writeRollout(processOnly, "the process home fallback");

    resolver = await load("server/transcripts.ts");
    const resolve = (id) => resolver.resolveTranscripts({
      id, provider: "codex", cwd: "/fixture", persistence: { sessionId: id, nativeHandle: id },
    });
    const live = await resolve("thread-live");
    assert.deepEqual(live.files.map((file) => file.path), [providerLive], "the configured provider home wins when the same rollout exists in process CODEX_HOME");
    const archived = await resolve("thread-archived");
    assert.deepEqual(archived.files.map((file) => file.path), [providerArchived], "archived Codex rollouts are resolved from the configured provider home");

    assert.deepEqual((await resolve("thread-process-fallback")).files.map((file) => file.path), [processOnly]);
    await writeFile(join(paseoHome, "config.json"), "{ malformed");
    resolver.clearTranscriptCaches();
    const fallback = await resolve("thread-process-fallback");
    assert.deepEqual(fallback.files.map((file) => file.path), [processOnly], "malformed Paseo config falls back to process CODEX_HOME");

    const fs = require("node:fs/promises");
    const readdir = fs.readdir;
    let deniedCode = "EACCES";
    const denied = join(providerHome, "sessions", "000-denied");
    const readable = rollout(providerHome, "sessions", "thread-readable");
    await mkdir(denied, { recursive: true });
    await writeRollout(readable, "readable despite an unrelated denied folder");
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: { codex: { env: { CODEX_HOME: providerHome } } } } }));
    fs.readdir = async (path, options) => {
      if (path === denied) throw Object.assign(new Error("Synthetic denied directory"), { code: deniedCode });
      const entries = await readdir(path, options);
      return path === join(providerHome, "sessions") ? entries.sort((a, b) => a.name.localeCompare(b.name)) : entries;
    };
    try {
      for (deniedCode of ["EACCES", "EPERM"]) {
        resolver.clearTranscriptCaches();
        assert.deepEqual((await resolve("thread-readable")).files.map(file => file.path), [readable], "one inaccessible child directory cannot discard other readable provider sessions");
        assert.deepEqual((await resolve("thread-process-fallback")).files.map(file => file.path), [processOnly]);
      }
    } finally { fs.readdir = readdir; }
    for (const home of [null, "", "relative/codex", 42, {}]) {
      await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: { codex: { env: { CODEX_HOME: home } } } } }));
      resolver.clearTranscriptCaches();
      assert.deepEqual((await resolve("thread-process-fallback")).files.map(file => file.path), [processOnly], "invalid or relative homes preserve the process-home fallback");
    }
  } finally {
    resolver?.clearTranscriptCaches();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
