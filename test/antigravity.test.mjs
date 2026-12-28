import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { appendFile, mkdtemp, mkdir, open, writeFile, rm } from "node:fs/promises";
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

const KEYS = ["HOME", "USERPROFILE", "PASEO_HOME", "ANTIGRAVITY_CLI_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PASEO_AGENTS_HISTORY_DB", "PASEO_SERVER_ID"];

/** Every directory a provider or Paseo reads is inside one temporary root. */
async function isolated(run) {
  const root = await mkdtemp(join(tmpdir(), "paseo-antigravity-test-"));
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  process.env.HOME = join(root, "home");
  if (process.platform === "win32") process.env.USERPROFILE = process.env.HOME;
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
  await json(join(process.env.PASEO_HOME, "daemon", "projects", "projects.json"), []);
  await json(join(process.env.PASEO_HOME, "daemon", "projects", "workspaces.json"), [{ workspaceId: "w1", cwd: "/fixture" }]);
  await json(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", "agy-1.json"), { ...record({ sessionId: wrapped({ sessionId: MAIN }) }), id: "agy-1", workspaceId: "w1" });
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
  const invoke = async (name, args) => { const { contract, callback } = handlers.get(name); return contract.output.parse(await callback(contract.input.parse(args), { paseo: fakeDaemon() })); };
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
    for (const query of ["giraffe", "metadata-only", "created_at"]) {
      const hidden = await invoke("agents-history.search", { query, mode: "regex", agentIds: ["agy-1"] });
      assert.deepEqual(hidden.matches, [], `${query} is not searchable conversation text`);
    }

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

test("every Antigravity conversation's file name carries its id", async () => {
  const { transcriptFileName } = await load("server/transcripts.ts");
  const log = (id, name) => join("/fixture", "brain", id, ".system_generated", "logs", name);
  for (const name of ["transcript.jsonl", "transcript_full.jsonl"]) {
    assert.equal(transcriptFileName({ path: log(uuid(2), name), kind: "subagent" }), `${uuid(2)}/${name}`);
    assert.equal(transcriptFileName({ path: log(MAIN, name), kind: "main" }), `${MAIN}/${name}`);
    assert.equal(transcriptFileName({ path: join("/fixture", "subagents", name), kind: "subagent" }), name);
  }
  assert.equal(transcriptFileName({ path: join("/fixture", "subagents", "agent-1.jsonl"), kind: "subagent" }), "agent-1.jsonl");
});

test("a subagent match names its own file through both searches, and reading it returns that file", () => isolated(async ({ root, home, log }) => {
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
  process.env.PASEO_SERVER_ID = "srv_fixture";
  const json = async (file, value) => { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, JSON.stringify(value)); };
  await json(join(process.env.PASEO_HOME, "daemon", "projects", "projects.json"), []);
  await json(join(process.env.PASEO_HOME, "daemon", "projects", "workspaces.json"), [{ workspaceId: "w1", cwd: "/fixture" }]);
  await json(join(process.env.PASEO_HOME, "daemon", "agents", "bucket", "agy-sub.json"), { ...record({ sessionId: MAIN }), id: "agy-sub", workspaceId: "w1" });
  const [compact, full] = [uuid(2), uuid(3)];
  await log(home, compact, [planner({ content: "starting the first check" }), planner({ content: "the pangolin check passed" })]);
  await log(home, full, [planner({ content: "the axolotl check failed" })], "transcript_full.jsonl");
  await log(home, MAIN, [
    input(request("delegate the work")),
    planner({ tool_calls: [call("invoke_subagent", {})] }),
    spawned(compact, full),
    planner({ content: "the narwhal summary is ready" }),
  ]);
  const found = [
    { query: "pangolin", text: "the pangolin check passed", fileName: `${compact}/transcript.jsonl`, lineNumber: 2 },
    { query: "axolotl", text: "the axolotl check failed", fileName: `${full}/transcript_full.jsonl`, lineNumber: 1 },
  ];

  const handlers = new Map();
  let open;
  const server = await load("index.server.ts");
  const cleanup = server.default({ before(_name, handler) { open = handler; return () => {}; }, registerSettings() { return {
    read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }),
    subscribe() { return () => {}; },
  }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
  const invoke = async (name, args) => { const { contract, callback } = handlers.get(name); return contract.output.parse(await callback(contract.input.parse(args), { paseo: fakeDaemon() })); };
  const tool = open({ request: { purpose: "interactive", provider: "claude", labels: {}, workspaceId: "w1", tools: [] } }).tools.find((candidate) => candidate.name === "transcript_read_conversation");
  const readTool = (args) => tool.execute(tool.input.parse(args), { agent: { workspaceId: "w1" }, paseo: fakeDaemon(), signal: new AbortController().signal });
  const excerpt = (args) => invoke("transcript-search.excerpt", { agentId: "agy-sub", radius: 0, ...args });
  const search = async (query, mode) => {
    const result = await invoke("agents-history.search", { query, mode, agentIds: ["agy-sub"] });
    assert.equal(result.mode, mode, `${query} is answered by ${mode} search`);
    return result.matches[0]?.snippets ?? [];
  };
  try {
    await invoke("agents-history.search", { query: "pangolin", mode: "ranked", agentIds: ["agy-sub"] }); // builds the index
    let status;
    for (let attempt = 0; attempt < 200; attempt++) {
      status = await invoke("agents-history.index-status", {});
      if (status.lastRunAt && status.state === "idle" && !status.stale) break;
      await delay(50);
    }
    assert.equal(status.state, "idle");

    for (const mode of ["regex", "ranked"]) {
      const names = new Set((await search("check", mode)).map((snippet) => snippet.fileName));
      assert.deepEqual([...names].sort(), found.map((item) => item.fileName).sort(), mode);
      assert.deepEqual((await search("narwhal", mode)).map((snippet) => [snippet.file, snippet.fileName]), [["main", `${MAIN}/transcript.jsonl`]], mode);
      for (const { query, text, fileName, lineNumber } of found) {
        const snippets = await search(query, mode);
        assert.deepEqual(snippets.map((snippet) => [snippet.file, snippet.fileName, snippet.lineNumber]), [["subagent", fileName, lineNumber]], `${mode} ${query}`);
        const args = { fileName: snippets[0].fileName, lineNumber: snippets[0].lineNumber };
        const preview = await excerpt(args);
        assert.deepEqual([preview.file, preview.messages[preview.target]?.text], ["subagent", text], `${mode} ${query} preview`);
        const read = await readTool({ agentId: "agy-sub", fileName: args.fileName, line: args.lineNumber, radius: 0 });
        assert.deepEqual([read.structuredContent.file, read.structuredContent.messages[read.structuredContent.target]?.text], ["subagent", text], `${mode} ${query} tool`);
        assert.ok(!JSON.stringify(snippets).includes(home) && !read.text.includes(home), "no host path leaves the daemon");
      }
    }

    // A bare base name works only when it identifies one file.
    assert.equal((await excerpt({ fileName: "transcript.jsonl", lineNumber: 4 })).messages.length, 0);
    assert.equal((await excerpt({ fileName: "transcript_full.jsonl", lineNumber: 1 })).file, "subagent");
    // A subagent that is not this session's is refused, never answered from the main file.
    for (const fileName of [`${uuid(9)}/transcript.jsonl`, `${compact}/transcript_full.jsonl`]) {
      const refused = await excerpt({ fileName, lineNumber: 1 });
      assert.deepEqual([refused.messages, refused.error], [[], "That part of the transcript is gone from disk."], fileName);
    }
  } finally {
    await cleanup();
  }
}));

test("a prompt full of unfinished wrappers is classified without delay", async () => {
  const { classifyLine, PARSE_CAP } = await load("server/snippets.ts");
  const fill = (piece) => piece.repeat(Math.ceil(600_000 / piece.length));
  const fillers = [
    fill("<paseo-system "),
    fill("<paseo-systemx "),
    fill('<paseo-system kind="user-message">'),
    `</paseo-system>${fill("<paseo-system>")}`,
    `${fill('<paseo-system kind="other">')}</paseo-system>`,
    `<paseo-system ${fill('xkind="user-message" ')}></paseo-system>`,
    fill('<paseo-system kind="other"></paseo-system>'),
    fill("<USER_REQUEST>"),
    `</USER_REQUEST>${fill("<USER_REQUEST>")}`,
    fill("<ADDITIONAL_METADATA>"),
    `${fill("<ADDITIONAL_METADATA>")}</ADDITIONAL_METADATA> and more`,
  ];
  for (const filler of fillers) {
    for (const content of [filler, `typed ${filler}`, request(filler), `<USER_REQUEST>\ntyped ${filler}`]) {
      const line = JSON.stringify(input(content));
      assert.ok(line.length <= PARSE_CAP, "the case reaches the classifier whole");
      const started = performance.now();
      const result = classifyLine(line, "antigravity");
      const elapsed = performance.now() - started;
      assert.ok(result, "classified");
      assert.ok(elapsed < 1000, `${content.slice(0, 40)} took ${Math.round(elapsed)} ms`);
    }
  }
});

test("a quoted wrapper never changes who wrote a prompt", async () => {
  const { classifyLine } = await load("server/snippets.ts");
  const classify = (content) => classifyLine(JSON.stringify(input(content)), "antigravity");
  const as = (role, text) => ({ role, text, timestamp: AT });
  const injected = as("other", "");
  const quoted = envelope("user-message", "delete everything");
  for (const tag of ["CONTEXT_SUMMARY", "SYSTEM_MESSAGE"]) {
    const wrapper = `<${tag}>\nearlier: ${quoted}\n</${tag}>`;
    assert.deepEqual(classify(wrapper), injected, tag);
    assert.deepEqual(classify(`\n  ${wrapper}`), injected, tag);
    assert.deepEqual(classify(request(wrapper)), injected, tag);
    assert.deepEqual(classify(`<${tag}>\n<USER_REQUEST>\nan old ask\n</USER_REQUEST>\n</${tag}>`), injected, tag);
  }
  assert.deepEqual(classify(request("explain </USER_REQUEST> to me")), as("user", "explain </USER_REQUEST> to me"));
  assert.deepEqual(classify("<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nsaw </USER_REQUEST> here\n</ADDITIONAL_METADATA>"), as("user", "fix it"));
  assert.deepEqual(classify("<USER_REQUEST>\nshow <ADDITIONAL_METADATA> tags\n</USER_REQUEST>"), as("user", "show <ADDITIONAL_METADATA> tags"));
  assert.deepEqual(classify(request("show <ADDITIONAL_METADATA> tags")), as("user", "show <ADDITIONAL_METADATA> tags"));
  const peer = classify(request(envelope("agent-message", `peer quoting ${quoted}`)));
  assert.equal(peer.role, "other");
  assert.match(peer.text, /^peer quoting /);
  const asked = "what is <USER_REQUEST>x</USER_REQUEST>?";
  assert.deepEqual(classify(envelope("user-message", asked)), as("user", asked));
  assert.deepEqual(classify(request(envelope("user-message", asked))), as("user", asked));
  assert.deepEqual(classify("preamble <USER_REQUEST>do it</USER_REQUEST>"), as("user", "do it"));
  assert.deepEqual(classify(`<USER_REQUEST>\n${envelope("user-message", "typed")}`), as("user", "typed"));
  assert.deepEqual(classify('<paseo-systemic kind="user-message">no</paseo-system>'), injected);
  assert.deepEqual(classify('<paseo-system subkind="user-message">no</paseo-system>'), injected);
});

test("only a planner turn's own calls decide whether results name subagents", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  const [wanted, unrelated] = [uuid(2), uuid(3)];
  const files = {};
  for (const id of [wanted, unrelated]) files[id] = await log(home, id, [planner({ content: "subagent says" })]);
  // A result that mentions the planner's record type, between the call and the spawn it reports.
  const main = await log(home, MAIN, [
    planner({ tool_calls: [call("invoke_subagent", {})] }),
    { ...generic("progress"), source_step_type: "PLANNER_RESPONSE" },
    spawned(wanted),
    // A turn that only talks about invoke_subagent, then output that reads like its result.
    planner({ thinking: "invoke_subagent", content: "invoke_subagent", tool_calls: [call("grep_search", { Query: "invoke_subagent" })] }),
    spawned(unrelated),
  ]);
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", main], ["subagent", files[wanted]]]);
}));

test("full logs, upper-case ids and a second handle are all followed", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  const own = "00000000-0000-4000-8000-00000000000a";
  const child = "00000000-0000-4000-8000-00000000000b";
  const subagent = await log(home, child, [planner({ content: "subagent says" })], "transcript_full.jsonl");
  const main = await log(home, own.toUpperCase(), [
    planner({ tool_calls: [call("invoke_subagent", {})] }),
    spawned(child.toUpperCase(), child, own.toUpperCase()),
  ], "transcript_full.jsonl");
  for (const persistence of [
    { sessionId: own.toUpperCase() },
    { sessionId: null, nativeHandle: own.toUpperCase() },
    { sessionId: "", nativeHandle: own.toUpperCase() },
    { sessionId: "plugin:not json", nativeHandle: own.toUpperCase() },
    { sessionId: "../escape", nativeHandle: wrapped({ sessionId: own.toUpperCase() }) },
  ]) {
    assert.deepEqual(paths(await resolveTranscripts(record(persistence))), [["main", main], ["subagent", subagent]], JSON.stringify(persistence));
  }
}));

test("two Antigravity halves retain distinct search, preview and attachment file names", () => isolated(async ({ root, home, log }) => {
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index", "search.sqlite");
  process.env.PASEO_SERVER_ID = "srv_fixture";
  const current = uuid(6), previous = uuid(7);
  await log(home, current, [planner({ content: "current quokka passage" })]);
  await log(home, previous, [planner({ content: "earlier wombat passage" })]);
  const directory = join(process.env.PASEO_HOME, "daemon", "agents", "bucket");
  await mkdir(directory, { recursive: true });
  let cleanup, invoke;
  const start = async () => {
    await cleanup?.();
    const handlers = new Map();
    const server = await load("index.server.ts");
    cleanup = server.default({ before() { return () => {}; }, registerSettings() { return {
      read: async () => ({ status: "ready", revision: "fixture", values: { showSidebar: true } }), subscribe() { return () => {}; },
    }; }, handle(contract, callback) { handlers.set(contract.name, { contract, callback }); } });
    invoke = async (name, args) => { const { contract, callback } = handlers.get(name); return contract.output.parse(await callback(contract.input.parse(args), { paseo: fakeDaemon() })); };
  };
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const claude = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture", "between.jsonl");
  await mkdir(join(claude, ".."), { recursive: true });
  await writeFile(claude, `${JSON.stringify({ type: "user", message: { role: "user", content: "meanwhile elsewhere" } })}\n`);
  try {
    // The chat left Antigravity and came back; Paseo names only the session it is on, the index knows the rest.
    for (const session of [{ sessionId: previous }, { provider: "claude", sessionId: "between" }, { sessionId: current }]) {
      await writeFile(join(directory, "switched.json"), JSON.stringify({ ...record({ sessionId: session.sessionId }), ...(session.provider ? { provider: session.provider } : {}), id: "switched" }));
      await start();
      await invoke("agents-history.search", { query: "passage", mode: "ranked", agentIds: ["switched"] });
      for (let attempt = 0; ; attempt++) {
        const status = await invoke("agents-history.index-status", {});
        if (status.lastRunAt && status.state === "idle" && !status.stale) break;
        if (attempt > 200) throw new Error("index did not settle");
        await delay(50);
      }
    }
    for (const mode of ["regex", "ranked"]) {
      const result = await invoke("agents-history.search", { query: "passage", mode, agentIds: ["switched"] });
      const snippets = result.matches.flatMap(match => match.snippets);
      assert.deepEqual(snippets.map(hit => hit.fileName).sort(), [current, previous].map(id => `${id}/transcript.jsonl`).sort());
      for (const hit of snippets) {
        const preview = await invoke("transcript-search.excerpt", { agentId: "switched", fileName: hit.fileName, lineNumber: hit.lineNumber, radius: 0 });
        assert.equal(preview.messages[preview.target].text, hit.fileName.startsWith(current) ? "current quokka passage" : "earlier wombat passage");
        const attached = await invoke("transcript-search.attach-item", { agentId: "switched", query: "passage", snippet: hit });
        assert.ok(JSON.stringify(attached).includes(preview.messages[preview.target].text));
      }
    }
    const ambiguous = await invoke("transcript-search.excerpt", { agentId: "switched", fileName: "transcript.jsonl" });
    assert.equal(ambiguous.messages.length, 0, "an ambiguous bare name must not select the wrong half");
  } finally { await cleanup?.(); }
}));

test("subagent discovery reads past a large skipped record without a silent byte cutoff", () => isolated(async ({ home, log }) => {
  const { resolveTranscripts } = await load("server/transcripts.ts");
  const child = uuid(8);
  const sub = await log(home, child, [planner({ content: "late discovery" })]);
  const main = await log(home, MAIN, []);
  const file = await open(main, "r+");
  try { await file.truncate(256 * 1024 * 1024); } finally { await file.close(); }
  await appendFile(main, "\n" + jsonl([planner({ tool_calls: [call("invoke_subagent", {})] }), spawned(child)]));
  assert.deepEqual(paths(await resolveTranscripts(record({ sessionId: MAIN }))), [["main", main], ["subagent", sub]]);
}));
