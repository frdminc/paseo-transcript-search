import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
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

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MAIN = uuid(1);
const AT = "2026-10-01T10:00:00Z";
const input = (content) => ({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: AT, content });
const planner = (fields) => ({ type: "PLANNER_RESPONSE", source: "MODEL", created_at: AT, ...fields });
const generic = (content) => ({ type: "GENERIC", source: "MODEL", created_at: AT, content });
const envelope = (kind, body) => `<paseo-system version="1" kind="${kind}" message-id="fixture">\n${body}\n</paseo-system>`;
const request = (body) => `<USER_REQUEST>\n${body}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmetadata-only\n</ADDITIONAL_METADATA>`;
const call = (name, args) => ({ name, args });
const spawned = (...ids) => generic(`Created At: ${AT}\nCreated the following subagent:\n${ids.map((id) => JSON.stringify({ conversationId: id, logAbsoluteUri: "file:///fixture" }, null, 2)).join("\n")}`);
const jsonl = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

const KEYS = ["HOME", "PASEO_HOME", "ANTIGRAVITY_CLI_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB"];

/** Every directory a provider or Paseo reads is inside one temporary root. */
async function isolated(run) {
  const root = await mkdtemp(join(tmpdir(), "paseo-antigravity-test-"));
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  process.env.HOME = join(root, "home");
  process.env.PASEO_HOME = join(root, "paseo");
  process.env.ANTIGRAVITY_CLI_HOME = join(root, "agy");
  const log = async (home, id, records, name = "transcript.jsonl") => {
    const directory = join(home, "brain", id, ".system_generated", "logs");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, name), jsonl(records));
    return join(directory, name);
  };
  try {
    await run({ root, home: process.env.ANTIGRAVITY_CLI_HOME, log });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
}

let serial = 0;
const record = (persistence) => ({ id: `agent-${++serial}`, provider: "antigravity", cwd: "/fixture", createdAt: AT, persistence });
const wrapped = (data) => `plugin:${JSON.stringify({ version: 1, data })}`;
const paths = (resolution) => resolution.files.map((file) => [file.kind, file.path]);

test("plugin envelopes and plain handles name the conversation", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  const file = await log(home, MAIN, [input("hello")]);
  for (const persistence of [
    { sessionId: wrapped({ sessionId: MAIN }) },
    { sessionId: wrapped({ conversationId: MAIN }) },
    { sessionId: JSON.stringify({ conversationId: MAIN }) },
    { sessionId: `plugin:${JSON.stringify({ sessionId: MAIN })}` },
    { sessionId: MAIN },
    { sessionId: null, nativeHandle: MAIN },
  ]) {
    assert.deepEqual(paths(await resolveTranscripts(record(persistence))), [["main", file]], JSON.stringify(persistence));
  }
}));

test("handles that could leave the brain directory, or hold no id, are refused", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  // A real file where a traversal would land, so refusal is the only reason to find nothing.
  await log(join(home, "brain"), "escape", [input("outside")]);
  const bad = ["../escape", "..", ".", "a/b", "a\\b", "/etc/passwd", `${MAIN}/..`, "-leading", "x".repeat(129)];
  const handles = [
    ...bad,
    ...bad.map((id) => wrapped({ sessionId: id })),
    ...bad.map((id) => wrapped({ conversationId: id })),
    "plugin:not json", "plugin:null", "plugin:\"text\"", wrapped({}), wrapped({ sessionId: 7 }),
  ];
  for (const sessionId of handles) {
    assert.deepEqual(await resolveTranscripts(record({ sessionId })), { files: [], reason: "no-session" }, sessionId);
  }
  assert.deepEqual(await resolveTranscripts(record(null)), { files: [], reason: "no-session" });
  assert.deepEqual(await resolveTranscripts(record({ sessionId: uuid(404) })), { files: [], reason: "file-missing" });
}));

test("the full log stands in for a missing compact one", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  const full = await log(home, MAIN, [input("full only")], "transcript_full.jsonl");
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", full]]);
  const compact = await log(home, MAIN, [input("compact")]);
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", compact]]);
}));

test("without ANTIGRAVITY_CLI_HOME the CLI directory is searched first, then the older one", () => isolated(async ({ root, home, log }) => {
  const { resolveTranscripts, antigravityRoot } = await load("server/transcripts.ts");
  const cli = join(root, "home", ".gemini", "antigravity-cli");
  const older = join(root, "home", ".gemini", "antigravity");
  const outside = await log(older, MAIN, [input("older")]);
  assert.equal(antigravityRoot(), home);
  assert.equal((await resolveTranscripts(record({ sessionId: MAIN }))).reason, "file-missing", "an explicit home is the only one searched");
  process.env.ANTIGRAVITY_CLI_HOME = "";
  assert.equal(antigravityRoot(), cli);
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", outside]]);
  const primary = await log(cli, MAIN, [input("cli")]);
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", primary]]);
}));

test("subagents come from invoke_subagent results only, and appended spawns are found", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  const [first, second, unrelated, absent] = [uuid(2), uuid(3), uuid(4), uuid(5)];
  const subs = {};
  for (const id of [first, second, unrelated]) subs[id] = await log(home, id, [planner({ content: "subagent says" })]);
  const main = await log(home, MAIN, [
    input("spawn"),
    planner({ tool_calls: [call("invoke_subagent", { Prompt: `report to ${unrelated}` })] }),
    spawned(first, MAIN, absent, "../escape"),
    spawned(first),
    planner({ tool_calls: [call("run_command", { CommandLine: "cat other.jsonl" })] }),
    generic(`Created the following subagent:\n${JSON.stringify({ conversationId: unrelated })}`),
    input(`Created the following subagent: ${JSON.stringify({ conversationId: unrelated })}`),
  ]);
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", main], ["subagent", subs[first]]]);

  // The next spawn arrives in two writes, the first ending mid-line.
  const next = jsonl([planner({ tool_calls: [call("invoke_subagent", {})] }), spawned(second)]);
  await appendFile(main, next.slice(0, -40));
  await resolveTranscripts(record({ sessionId: MAIN }));
  await appendFile(main, next.slice(-40));
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", main], ["subagent", subs[first]], ["subagent", subs[second]]]);

  // A shorter file is a different file: nothing remembered from the old one survives.
  await writeFile(main, jsonl([input("rewritten")]));
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", main]]);
}));

test("prompts lose their wrappers, and only what a person typed counts as theirs", async () => {
  const { classifyLine, isInjectedUserText, sniffRole } = await load("server/snippets.ts");
  const classify = (value) => classifyLine(JSON.stringify(value), "antigravity");
  const as = (role, text) => ({ role, text, timestamp: AT });
  assert.deepEqual(classify(input(request("fix the invoice bug"))), as("user", "fix the invoice bug"));
  assert.deepEqual(classify(input("plain prompt\n<ADDITIONAL_METADATA>\nmetadata-only\n</ADDITIONAL_METADATA>\n")), as("user", "plain prompt"));
  assert.deepEqual(
    classify(input(request(`${envelope("user-message", "compare &lt;a&gt; &amp;lt; &quot;b&quot; &apos;c&apos;")}\n${envelope("agent-message", "peer words")}\n${envelope("user-message", "  and d  ")}\n${envelope("user-message", " ")}`))),
    as("user", "compare <a> &lt; \"b\" 'c'\nand d"),
  );
  assert.deepEqual(classify(input(request(envelope("agent-message", "peer &amp; report")))), as("other", "peer & report"));
  assert.deepEqual(classify(input(request("<CONTEXT_SUMMARY>\nearlier work\n</CONTEXT_SUMMARY>"))), as("other", ""));
  assert.deepEqual(classify(input(envelope("system-notice", "notice"))), as("other", ""));
  assert.equal(isInjectedUserText("antigravity", "<div> typed by a person"), false);
  assert.deepEqual(classify({ type: "SYSTEM_MESSAGE", created_at: AT, content: "system" }), as("other", ""));
  assert.deepEqual(classify(generic("tool output")), as("other", ""));
  assert.equal(sniffRole('{"step_index":1,"type":"USER_INPUT","content":"'), "user");
  assert.equal(sniffRole('{"step_index":1,"type":"PLANNER_RESPONSE","content":"'), "assistant");
});

test("replies are what the agent said or called, never what it thought", async () => {
  const { classifyLine } = await load("server/snippets.ts");
  const classify = (fields) => classifyLine(JSON.stringify(planner(fields)), "antigravity");
  const spoken = classify({ content: " done ", thinking: "secret reasoning", tool_calls: [call("run_command", {})] });
  assert.deepEqual(spoken, { role: "assistant", text: "done", timestamp: AT });
  assert.deepEqual(classify({ thinking: "secret reasoning" }), { role: "other", text: "", timestamp: AT });
  assert.deepEqual(classify({ content: "", thinking: "secret reasoning", tool_calls: [] }), { role: "other", text: "", timestamp: AT });
  const tools = classify({
    thinking: "secret reasoning",
    tool_calls: [call("run_command", { CommandLine: JSON.stringify("npm test"), IsDaemon: "false" }), { name: "read_file", arguments: { Path: "/fixture/a.ts" } }, { input: "raw" }],
  });
  assert.equal(tools.role, "tool");
  assert.equal(tools.text, 'run_command {"CommandLine":"npm test","IsDaemon":"false"}\nread_file {"Path":"/fixture/a.ts"}\ntool raw');
});

test("search, previews and the index read Antigravity sessions", () => isolated(async ({ root, home, log }) => {
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
  const json = async (file, value) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, JSON.stringify(value)); };
  await json(join(process.env.PASEO_HOME, "projects", "projects.json"), []);
  await json(join(process.env.PASEO_HOME, "projects", "workspaces.json"), [{ workspaceId: "w1", cwd: "/fixture" }]);
  await json(join(process.env.PASEO_HOME, "agents", "bucket", "agy-1.json"), { ...record({ sessionId: wrapped({ sessionId: MAIN }) }), id: "agy-1", workspaceId: "w1" });
  await log(home, MAIN, [
    input(request(envelope("user-message", "&lt;b&gt;okapi&lt;/b&gt; labels are missing"))),
    planner({ thinking: "giraffe reasoning" }),
    planner({ tool_calls: [call("run_command", { CommandLine: JSON.stringify("grep zebra") }), call("read_file", { Path: JSON.stringify("/fixture/label.ts") })] }),
    planner({ content: "The zebra renderer drops the label.", thinking: "giraffe reasoning" }),
  ]);

  const handlers = new Map();
  const server = await load("index.server.ts");
  const cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
    read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }),
    subscribe() { return () => {}; },
  }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
  const invoke = async (name, args) => { const { contract, callback } = handlers.get(name); return contract.output.parse(await callback(contract.input.parse(args), {})); };
  try {
    const census = await invoke("agents-history.list", {});
    assert.equal(census.agents[0].transcript.searchable, true);

    const literal = await invoke("agents-history.search", { query: "zebra renderer", mode: "regex", agentIds: ["agy-1"] });
    const snippet = literal.matches[0].snippets[0];
    assert.equal(snippet.role, "assistant");
    const preview = await invoke("transcript-search.excerpt", { agentId: "agy-1", lineNumber: snippet.lineNumber, radius: 5, query: "zebra" });
    assert.deepEqual(preview.messages.map((message) => message.role), ["user", "tool", "assistant"]);
    assert.equal(preview.messages[0].text, "<b>okapi</b> labels are missing");
    assert.equal(preview.messages[1].tool, "run_command");
    assert.equal(preview.messages[1].text, "grep zebra; read_file /fixture/label.ts");
    assert.ok(!JSON.stringify(preview).includes("giraffe"));

    const ranked = (query) => invoke("agents-history.search", { query, mode: "ranked", agentIds: ["agy-1"] });
    await ranked("okapi"); // the first ranked search builds the index
    let status;
    for (let attempt = 0; attempt < 200; attempt++) {
      status = await invoke("agents-history.index-status", {});
      if (status.lastRunAt && status.state === "idle" && !status.stale) break;
      await delay(50);
    }
    assert.equal(status.state, "idle");
    for (const [query, role] of [["okapi", "user"], ["renderer", "assistant"]]) {
      const result = await ranked(query);
      assert.equal(result.mode, "ranked");
      assert.deepEqual(result.matches.map((match) => match.agentId), ["agy-1"], `${query} is indexed`);
      assert.equal(result.matches[0].snippets[0].role, role);
    }
    assert.deepEqual((await ranked("giraffe")).matches, [], "reasoning is not indexed");
    assert.deepEqual((await ranked("metadata")).matches, [], "injected metadata is not indexed");
  } finally {
    await cleanup();
  }
}));
