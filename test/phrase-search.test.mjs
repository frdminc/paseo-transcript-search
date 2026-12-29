import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const repo = resolve(import.meta.dirname, "..");

/** One bundle, so the agent tool and the indexer share the same open index. */
async function load() {
  const built = await build({
    stdin: {
      contents: `export { contributeAgentTools } from "./server/native-tools";
        export { requestSync, getIndexStatus, getIndexHandle, stopIndexer } from "./server/indexer";
        export { phraseSearch, phraseExpression } from "./server/phrase-search";
        export { loadAgentRecords, resolveWorkspace } from "./server/census";`,
      resolveDir: repo,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["@getpaseo/plugin", "zod"],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

const ERROR = "Failed to spawn Claude Code process: Process launcher helper exited unexpectedly";

async function waitForIndex(server) {
  for (let i = 0; i < 200; i++) {
    const status = server.getIndexStatus();
    if (status.state === "idle" && !status.stale && status.indexedFiles === status.totalFiles && status.totalFiles > 0) return status;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`index did not settle: ${JSON.stringify(server.getIndexStatus())}`);
}

test("host search answers exact phrases from the index, tool output included, and reads unindexed tails", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-phrase-test-"));
  const keys = ["PASEO_HOME", "PASEO_AGENTS_HISTORY_DB", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let server;
  try {
    process.env.PASEO_HOME = join(root, "paseo");
    process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.CODEX_HOME = join(root, "codex");
    const agentsDir = join(process.env.PASEO_HOME, "daemon", "agents", "fixture");
    const projectsDir = join(process.env.PASEO_HOME, "daemon", "projects");
    const claudeDir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    const codexDir = join(process.env.CODEX_HOME, "sessions", "2026", "10", "01");
    for (const dir of [agentsDir, projectsDir, claudeDir, codexDir]) await mkdir(dir, { recursive: true });
    await writeFile(join(projectsDir, "projects.json"), "[]");
    await writeFile(join(projectsDir, "workspaces.json"), JSON.stringify([
      { workspaceId: "ws-1", cwd: "/fixture", title: "Fixture" },
      { workspaceId: "ws-2", cwd: "/fixture", title: "Elsewhere" },
    ]));
    const agent = (id, provider, workspaceId, lastActivityAt) => writeFile(join(agentsDir, `${id}.json`), JSON.stringify({
      id, provider, cwd: "/fixture", workspaceId, title: id, createdAt: "2026-10-01T00:00:00Z", lastActivityAt, persistence: { sessionId: id, nativeHandle: id },
    }));
    const lines = (file, records) => writeFile(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    await agent("older", "claude", "ws-1", "2026-10-02T00:00:00Z");
    await agent("newer", "claude", "ws-2", "2026-10-05T00:00:00Z");
    await agent("codex", "codex", "ws-2", "2026-10-03T00:00:00Z");
    await agent("scrambled", "claude", "ws-1", "2026-10-06T00:00:00Z");
    await agent("late", "claude", "ws-1", "2026-10-04T00:00:00Z");
    await lines(join(claudeDir, "older.jsonl"), [
      { type: "user", message: { role: "user", content: "start the worker" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "run-worker" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `Error: ${ERROR} (code 1)` }] } },
    ]);
    await lines(join(claudeDir, "newer.jsonl"), [
      { type: "assistant", message: { role: "assistant", content: `It said "${ERROR.toUpperCase()}" again.` } },
    ]);
    await lines(join(codexDir, "rollout-2026-10-01T00-00-00-codex.jsonl"), [
      { type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: `stderr:\n${ERROR.replace("helper exited", "helper\n   exited")}` } },
    ]);
    // The phrase's words in order but other punctuation: the index offers it, the literal check drops it.
    await lines(join(claudeDir, "scrambled.jsonl"), [
      { type: "user", message: { role: "user", content: "failed to spawn claude-code process; process launcher helper exited unexpectedly" } },
    ]);
    await lines(join(claudeDir, "late.jsonl"), [{ type: "user", message: { role: "user", content: "nothing relevant yet" } }]);

    await appendFile(join(claudeDir, "older.jsonl"), JSON.stringify({ type: "ai-title", aiTitle: "running jobs" }) + "\n");
    server = await load();
    assert.equal(server.resolveWorkspace({workspaceId: "gone", cwd: "/fixture"},
      {byId: new Map(), byCwd: new Map([["/fixture", {workspaceId: "foreign"}]])}), null);
    let open;
    server.contributeAgentTools({ before(_name, handler) { open = handler; return () => {}; } });
    const [search] = open({ request: { purpose: "interactive", provider: "claude", labels: {}, workspaceId: "ws-1", tools: [] } }).tools;
    const call = (input) => search.execute(search.input.parse(input), { agent: { workspaceId: "ws-1" }, paseo: fakeDaemon(), signal: new AbortController().signal });

    // The first call asks for the index and answers from direct reads while it builds.
    const first = await call({ query: ERROR, scope: "host" });
    assert.deepEqual(first.structuredContent.matches.map((match) => match.agentId), ["newer", "codex", "older"]);
    await waitForIndex(server);

    // Check indexed candidates before appending, independent of sync timing.
    const handle = server.getIndexHandle();
    const indexed = handle.db.prepare("SELECT COUNT(*) AS n FROM lines WHERE lines MATCH ?").get(server.phraseExpression(ERROR));
    assert.equal(Number(indexed.n), 4, "older, newer, codex and the re-punctuated line are candidates");
    const partial = await call({ query: "runn", scope: "host" });
    assert.ok(partial.structuredContent.matches.some(hit => hit.agentId === "older"));

    // A line appended after the sync is read straight from the file.
    await appendFile(join(claudeDir, "late.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: ERROR }] } }) + "\n");

    const found = await call({ query: ERROR, scope: "host" });
    assert.equal(found.isError, undefined, found.text);
    const result = found.structuredContent;
    assert.equal(result.incomplete, undefined, "nothing is left unsearched once the index caught up");
    assert.deepEqual(result.matches.map((match) => match.agentId), ["newer", "late", "codex", "older"], "newest session first; other punctuation is not the phrase");
    const byId = Object.fromEntries(result.matches.map((match) => [match.agentId, match]));
    assert.equal(byId.older.snippets[0].role, "tool", "a tool's output is searchable");
    assert.equal(byId.older.snippets[0].lineNumber, 3);
    assert.equal(byId.older.snippets[0].match, ERROR);
    assert.equal(byId.newer.snippets[0].match, ERROR.toUpperCase(), "case-insensitive");
    assert.match(byId.codex.snippets[0].match, /helper\s+exited/, "a line break inside the phrase still matches");
    assert.equal(byId.late.snippets[0].lineNumber, 2);

    // A scoped search stays scoped.
    const scoped = await call({ query: ERROR });
    assert.deepEqual(scoped.structuredContent.matches.map((match) => match.agentId), ["late", "older"]);
    const limited = await call({ query: ERROR, scope: "host", limit: 2 });
    assert.deepEqual(limited.structuredContent.matches.map((match) => match.agentId), ["newer", "late"]);
    assert.equal(limited.structuredContent.outputTruncated, true);

    // A partial last word matches as a prefix; a phrase nobody wrote finds nothing.
    const prefix = await call({ query: "launcher helper exi", scope: "host" });
    assert.equal(prefix.structuredContent.matches.length, 5, "the re-punctuated line holds this part literally");
    const none = await call({ query: "helper launcher", scope: "host" });
    assert.deepEqual(none.structuredContent.matches, []);

    // Out of time: what was not read is reported, not silently dropped.
    const records = await server.loadAgentRecords();
    await appendFile(join(claudeDir, "late.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: ERROR } }) + "\n");
    const rushed = await server.phraseSearch({ query: ERROR, agents: records, limit: 10, perAgentLimit: 3, budgetMs: 0 }, handle);
    assert.ok(rushed.unscannedBytes > 0);
    assert.deepEqual(rushed.matches.map((match) => match.agentId).filter(id => id !== "late").sort(), ["codex", "newer", "older"], "indexed hits come back even with no time left");
  } finally {
    await server?.stopIndexer();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});
