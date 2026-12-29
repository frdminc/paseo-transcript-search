import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);

async function load(entry) {
  const built = await build({
    stdin: { contents: `export * from "./${entry}"; import * as all from "./${entry}"; export default all.default; export { connectDaemon } from "./server/daemon";`, resolveDir: process.cwd(), loader: "ts" },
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

const marked = (parts) => parts.filter((part) => part.mark).map((part) => part.text);

test("ranked FTS5 search finds CJK words mid-sentence, mixed CJK+Latin text, and metadata without leaking separators", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-cjk-test-"));
  const keys = ["PASEO_HOME", "PASEO_AGENTS_HISTORY_DB", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let stopIndexer;
  try {
    process.env.PASEO_HOME = join(root, "paseo");
    process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.CODEX_HOME = join(root, "codex");

    const agentsDir = join(process.env.PASEO_HOME, "daemon", "agents", "fixture");
    const projectsDir = join(process.env.PASEO_HOME, "daemon", "projects");
    const claudeDir = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    await mkdir(agentsDir, { recursive: true });
    await mkdir(projectsDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      join(projectsDir, "workspaces.json"),
      JSON.stringify([{ workspaceId: "ws-1", cwd: "/fixture", title: "示例工作区" }]),
    );
    await writeFile(
      join(agentsDir, "cjk.json"),
      JSON.stringify({
        id: "cjk",
        provider: "claude",
        cwd: "/fixture",
        workspaceId: "ws-1",
        title: "排查重试逻辑",
        createdAt: "2026-10-01T00:00:00Z",
        persistence: { sessionId: "cjk" },
      }),
    );
    await writeFile(
      join(agentsDir, "other.json"),
      JSON.stringify({
        id: "other",
        provider: "claude",
        cwd: "/fixture",
        workspaceId: "ws-1",
        title: "无关记录",
        createdAt: "2026-10-01T00:00:00Z",
        persistence: { sessionId: "other" },
      }),
    );
    await writeFile(
      join(claudeDir, "cjk.jsonl"),
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "请检查webhook重试机制，오늘 배포" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: "了解、日本語テストも確認します" } }),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(claudeDir, "other.jsonl"),
      JSON.stringify({ type: "user", message: { role: "user", content: "重新配置测试环境" } }) + "\n",
    );

    const indexer = await load("server/indexer.ts"); indexer.connectDaemon(fakeDaemon());
    stopIndexer = indexer.stopIndexer;
    const { rankedSearch } = await load("server/ranked-search.ts");
    const { CJK_SEP } = await load("server/fts-query.ts");

    const handle = indexer.getIndexHandle();
    assert.ok(handle, "built-in sqlite index should open");
    indexer.requestSync("test");
    for (let i = 0; i < 100 && indexer.getIndexStatus().chunks < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const search = (query) =>
      rankedSearch(
        { agentIds: ["cjk", "other"], query, mode: "ranked", regex: false, caseSensitive: false, perAgentLimit: 3 },
        handle,
        new Map(),
      );

    // 2-character Chinese word in the middle of a sentence; non-adjacent characters must not match.
    const zhHit = search("重试");
    assert.deepEqual(zhHit.matches.map((m) => m.agentId), ["cjk"]);
    assert.equal(zhHit.matches[0].metadataHit, true);
    assert.ok(zhHit.matches[0].metadataFields?.includes("title"));
    const snippet = zhHit.matches[0].snippets[0];
    assert.equal(snippet.match, "重试");
    assert.equal(`${snippet.before}${snippet.match}${snippet.after}`.includes(CJK_SEP), false);
    assert.ok(`${snippet.before}${snippet.match}${snippet.after}`.includes("오늘 배포"), "real Korean spaces are preserved");

    // Latin word sandwiched between Chinese characters with no spaces.
    const latinHit = search("webhook");
    assert.deepEqual(latinHit.matches.map((m) => m.agentId), ["cjk"]);
    assert.equal(latinHit.matches[0].snippets[0].match, "webhook");

    // Multi-word CJK + Latin query in any order.
    const mixedHit = search("重试 webhook");
    assert.deepEqual(mixedHit.matches.map((m) => m.agentId), ["cjk"]);

    // Japanese kanji + katakana and Korean hangul.
    assert.deepEqual(search("テスト").matches.map((m) => m.agentId), ["cjk"]);
    assert.deepEqual(search("배포").matches.map((m) => m.agentId), ["cjk"]);
  } finally {
    await stopIndexer?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("highlight and indexedWordPatterns match CJK mid-sentence and Latin sandwiched by CJK", async () => {
  const { segments, indexedWordPatterns } = await load("shared/highlight.ts");
  const ranked = (query) => ({ query, regex: false, caseSensitive: false, ranked: true });

  assert.deepEqual(marked(segments("请检查重试机制", ranked("重试"))), ["重试"]);
  assert.deepEqual(marked(segments("重新配置测试环境", ranked("重试"))), []);
  assert.deepEqual(marked(segments("检查webhook重试", ranked("webhook"))), ["webhook"]);
  assert.deepEqual(marked(segments("检查webhook重试", ranked("重试 webhook"))), ["webhook", "重试"]);
  assert.deepEqual(marked(segments("mywebhook", ranked("webhook"))), []);
  assert.deepEqual(marked(segments("检查重试webhooks", ranked("重试web"))), ["重试webhooks"]);

  const patterns = indexedWordPatterns("重试 webhook");
  assert.equal(patterns.every((re) => re.test("检查webhook重试")), true);
  assert.equal(patterns.every((re) => re.test("重新配置测试 webhook")), false);
});

test("CJK phrase highlights and name matches follow FTS across token separators", async () => {
  const { segmentCjk, buildMatchExpression, tokenizeQuery } = await load("server/fts-query.ts");
  const { segments, indexedWordPatterns } = await load("shared/highlight.ts");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE VIRTUAL TABLE docs USING fts5(text, tokenize='porter unicode61')");
  try {
    for (const [query, text] of [["重-试", "重试"], ["--重试", "重试"], ["webhook.重试", "webhook重试"], ["重试", "重\n试"], ["重试", "重 试"], ["重试", "重-试"], ["重试web", "重试 webhooks"], ["webhook重试", "webhook 重试"], ["テスト", "テ ス ト"], ["배포", "배 포"], ["𠮷野", "𠮷野"]]) {
      db.exec("DELETE FROM docs");
      db.prepare("INSERT INTO docs VALUES (?)").run(segmentCjk(text));
      const expression = buildMatchExpression(tokenizeQuery(query), { operator: "AND", prefixLast: true });
      assert.equal(db.prepare("SELECT count(*) AS count FROM docs WHERE docs MATCH ?").get(expression).count, 1);
      assert.deepEqual(marked(segments(text, { query, ranked: true, regex: false, caseSensitive: false })), [text], `${query} marks the same phrase that FTS matched`);
      assert.equal(indexedWordPatterns(query).every(re => re.test(text)), true, `${query} also matches a title`);
    }
    assert.deepEqual(marked(segments("重 试", { query: "重试", ranked: false, regex: false, caseSensitive: false })), [], "grep highlights still require the literal phrase");
    assert.equal(indexedWordPatterns("重试").every(re => re.test("重新试")), false);
    assert.equal(indexedWordPatterns("web-hook").every(re => re.test("webhook")), false, "Latin tokens still need a separator");
  } finally { db.close(); }
});

test("a version2 cache is rebuilt from unchanged transcripts with CJK tokenization", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-cjk-migrate-"));
  const keys = ["PASEO_HOME", "PASEO_AGENTS_HISTORY_DB", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let stop;
  try {
    process.env.PASEO_HOME = join(root, "paseo");
    process.env.PASEO_AGENTS_HISTORY_DB = join(root, "old.sqlite");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.CODEX_HOME = join(root, "codex");
    const agents = join(process.env.PASEO_HOME, "daemon", "agents", "fixture");
    const transcripts = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    await mkdir(agents, { recursive: true }); await mkdir(transcripts, { recursive: true });
    await writeFile(join(agents, "old.json"), JSON.stringify({ id: "old", provider: "claude", cwd: "/fixture", createdAt: "2026-10-01T00:00:00Z", persistence: { sessionId: "old" } }));
    const text = "请检查重试机制";
    await writeFile(join(transcripts, "old.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
    const old = new DatabaseSync(process.env.PASEO_AGENTS_HISTORY_DB);
    old.exec("PRAGMA user_version=2; CREATE VIRTUAL TABLE old_chunks USING fts5(text,tokenize='porter unicode61')");
    old.prepare("INSERT INTO old_chunks VALUES (?)").run(text);
    assert.equal(old.prepare("SELECT count(*) AS count FROM old_chunks WHERE old_chunks MATCH ?").get('"重试"').count, 0);
    old.close();
    const indexer = await load("server/indexer.ts"); indexer.connectDaemon(fakeDaemon()); stop = indexer.stopIndexer;
    const { rankedSearch } = await load("server/ranked-search.ts");
    const handle = indexer.getIndexHandle(); assert.ok(handle);
    assert.equal(handle.db.prepare("PRAGMA user_version").get().user_version, 5);
    assert.equal(handle.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='old_chunks'").get().count, 0);
    indexer.requestSync("test migration");
    for (let attempt = 0; ; attempt++) {
      const status = indexer.getIndexStatus();
      if (status.lastRunAt && status.state === "idle" && !status.stale) break;
      if (attempt > 200) throw new Error("migration index did not settle");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const result = rankedSearch({ agentIds: ["old"], query: "重试", mode: "ranked", regex: false, caseSensitive: false, perAgentLimit: 3 }, handle, new Map());
    assert.deepEqual(result.matches.map(match => match.agentId), ["old"]);
    assert.equal(result.matches[0].snippets[0].match, "重试");
  } finally {
    await stop?.();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
