import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Matching and sorting are separate: the sort only reorders what the engine matched, and every
// enabled match setting is honoured by the engine that answers.

const require = createRequire(import.meta.url);
async function load(entry, plugins = []) {
  const built = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"], plugins });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}
const marked = (parts) => parts.filter((part) => part.mark).map((part) => part.text);

const NOW = Date.parse("2026-11-05T15:00:00");
const ago = (days) => new Date(NOW - days * 864e5).toISOString();
const agent = (id, title, days, workspaceId = "w") => ({ id, workspaceId, provider: "claude", title, status: "idle", archivedAt: null, createdAt: ago(days), lastActivityAt: ago(days), model: null, transcript: { searchable: true, fileCount: 1 } });
const census = (agents) => ({
  projects: [],
  workspaces: [{ workspaceId: "w", projectId: null, cwd: "/home/user/app", kind: null, displayName: "app", title: "app", branch: null, createdAt: null, updatedAt: null, archivedAt: null, pinnedAt: null, autoArchivedChangeRequestUrl: null, labels: [] }],
  agents,
  generatedAt: new Date(NOW).toISOString(),
});
const hit = (hostKey, host, id, score) => ({ agentId: hostKey(host, id), snippets: [{ file: "main", lineNumber: 1, role: "assistant", before: "", match: "webhook", after: " retry" }], truncated: false, hitCount: 1, ...(score === undefined ? {} : { score }) });

test("the sort never changes how a query is matched", async () => {
  const { EMPTY_FILTERS, matchSettings, sortsByRelevance } = await load("shared/model.ts");
  const newest = { ...EMPTY_FILTERS, ranked: false };
  const best = { ...EMPTY_FILTERS, ranked: true };
  const words = (filters) => ({ ...filters, query: "webhook retry" });

  assert.deepEqual(matchSettings(words(newest)), { mode: "ranked", regex: false, caseSensitive: false }, "Newest first matches every word through the index");
  assert.deepEqual(matchSettings(words(best)), matchSettings(words(newest)), "Best match asks the same question");

  // The index cannot tell letter case apart, so Match case greps the text as written.
  assert.deepEqual(matchSettings({ ...words(newest), caseSensitive: true }), { mode: "regex", regex: false, caseSensitive: true });
  // Best match needs the index's scores; its Match case toggle is disabled, and ignored everywhere.
  assert.deepEqual(matchSettings({ ...words(best), caseSensitive: true }), { mode: "ranked", regex: false, caseSensitive: false });

  assert.equal(matchSettings({ ...newest, query: "\\d{3}", regex: true }).mode, "regex");
  assert.equal(matchSettings({ ...best, query: "\\d{3}", regex: true }).mode, "regex", "a regex always greps");
  assert.equal(sortsByRelevance({ ...best, regex: true }), false, "a regex has no score to rank by");
  assert.equal(EMPTY_FILTERS.ranked, true, "Best match is the default sort");
});

test("Match case reaches an engine that enforces letter case", async () => {
  const root = await mkdtemp(join(tmpdir(), "matching-sort-test-"));
  const saved = process.env.PASEO_AGENTS_HISTORY_DB;
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "search.sqlite");
  const { EMPTY_FILTERS, matchSettings } = await load("shared/model.ts");
  const { openIndex, closeIndex } = await load("server/index-db.ts");
  const { rankedSearch } = await load("server/ranked-search.ts");
  const opened = openIndex();
  assert.ok(opened.ok, "Node 24 ships node:sqlite with FTS5");
  try {
    opened.handle.db.prepare("INSERT INTO files(id,path,agent_id,provider,kind) VALUES(?,?,?,?,?)").run(1, "/home/user/demo.jsonl", "demo", "claude", "main");
    opened.handle.db.prepare("INSERT INTO chunks(text,agent_id,file_id,line,role,ts) VALUES(?,?,?,?,?,?)").run("UPPERCASE NEEDLE", "demo", 1, 1, "user", null);
    const filters = { ...EMPTY_FILTERS, ranked: false, caseSensitive: true, query: "needle" };
    // Why: the index finds the uppercase line for a lowercase query.
    assert.equal(rankedSearch({ ...filters, mode: "ranked", agentIds: ["demo"], perAgentLimit: 3 }, opened.handle, new Map()).matches.length, 1);
    // So a case-sensitive search must never be sent to it (grep's case handling is covered in search.test.mjs).
    for (const ranked of [false, true]) {
      const settings = matchSettings({ ...filters, ranked });
      assert.ok(!(settings.caseSensitive && settings.mode === "ranked"), `Match case is honoured, not silently dropped (ranked: ${ranked})`);
    }
  } finally {
    closeIndex(opened.handle);
    if (saved === undefined) delete process.env.PASEO_AGENTS_HISTORY_DB; else process.env.PASEO_AGENTS_HISTORY_DB = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test("switching the sort keeps the same sessions and only reorders them", async () => {
  const { scopeHistory, hostKey } = await load("shared/host-model.ts");
  const { EMPTY_FILTERS } = await load("shared/model.ts");
  const { buildResults, describeAnswer, groupResults, highlightFor, ranksByScore, cursorsOf, reconcileCursor } = await load("shared/results.ts");
  const rows = scopeHistory({ serverId: "dev-box", label: "dev-box" }, census([agent("new", "Fresh notes", 0), agent("old", "Old notes", 20), agent("mid", "Middle notes", 3)])).rows;
  const matches = new Map([hit(hostKey, "dev-box", "new", 1), hit(hostKey, "dev-box", "old", 9), hit(hostKey, "dev-box", "mid", 4)].map((m) => [m.agentId, m]));
  const filters = { ...EMPTY_FILTERS, query: "webhook retry" };
  const view = (ranked) => {
    const shown = describeAnswer({ ...filters, ranked }, { matches, mode: "ranked", hostModes: new Map([["dev-box", "ranked"]]) });
    const order = ranksByScore({ ...filters, ranked }, shown);
    const results = buildResults(rows, { ...filters, ranked }, { nowMs: NOW, matches: shown.matches, ranked: order, engineFor: (host) => highlightFor(shown, host), hostIds: new Set() });
    return { results, groups: groupResults(results, NOW, order), shown };
  };
  const newest = view(false), best = view(true);
  assert.deepEqual(newest.results.map((r) => r.agent.title), ["Fresh notes", "Middle notes", "Old notes"]);
  assert.deepEqual(best.results.map((r) => r.agent.title), ["Old notes", "Middle notes", "Fresh notes"]);
  assert.deepEqual(new Set(best.results.map((r) => r.key)), new Set(newest.results.map((r) => r.key)), "same sessions under either sort");
  assert.deepEqual(newest.shown.highlight, best.shown.highlight, "and the same marks");
  assert.deepEqual(best.groups.map((g) => g.label), ["Best matches"]);
  assert.deepEqual(newest.groups.map((g) => g.label), ["Today", "This week", "This month"]);
  // The selected line survives the switch.
  const selected = cursorsOf(newest.groups)[2];
  assert.deepEqual(reconcileCursor(cursorsOf(best.groups), selected), selected);
});

test("Best match keeps newest first when the answer has no comparable scores", async () => {
  const { scopeHistory, hostKey, mergeSearch } = await load("shared/host-model.ts");
  const { EMPTY_FILTERS } = await load("shared/model.ts");
  const { buildResults, describeAnswer, groupResults, highlightFor, ranksByScore } = await load("shared/results.ts");
  const { segments } = await load("shared/highlight.ts");
  const filters = { ...EMPTY_FILTERS, ranked: true, query: "webhook retry" };
  const rows = [
    ...scopeHistory({ serverId: "dev-box", label: "dev-box" }, census([agent("session", "Grep host session", 0)])).rows,
    ...scopeHistory({ serverId: "laptop", label: "laptop" }, census([agent("session", "Index host session", 1)])).rows,
  ];

  // One host's index is still building (grep stood in), the other's answered with scores.
  const answers = [
    { matches: [hit(hostKey, "dev-box", "session")], searchedAgents: 1, unsearchableAgents: [], durationMs: 1, outputTruncated: false, mode: "regex", fallback: "index-empty" },
    { matches: [hit(hostKey, "laptop", "session", 9)], searchedAgents: 1, unsearchableAgents: [], durationMs: 1, outputTruncated: false, mode: "ranked" },
  ];
  const merged = mergeSearch(answers);
  const matches = new Map(merged.matches.map((m) => [m.agentId, m]));
  const hostModes = new Map([["dev-box", "regex"], ["laptop", "ranked"]]);
  const mixed = describeAnswer(filters, { matches, mode: merged.mode, hostModes });
  assert.equal(ranksByScore(filters, mixed), false, "mixed scores cannot be compared");
  const results = buildResults(rows, filters, { nowMs: NOW, matches, ranked: ranksByScore(filters, mixed), engineFor: (host) => highlightFor(mixed, host) });
  assert.deepEqual(results.map((r) => r.host.id), ["dev-box", "laptop"], "an older indexed hit does not jump a newer grep hit");
  assert.deepEqual(groupResults(results, NOW, false).map((g) => g.label), ["Today", "Yesterday"]);
  const line = "retry the webhook; webhook retry";
  assert.deepEqual(marked(segments(line, highlightFor(mixed, "laptop"))), ["retry", "webhook", "webhook", "retry"], "the index host matched word by word");
  assert.deepEqual(marked(segments(line, highlightFor(mixed, "dev-box"))), ["webhook retry"], "the grep host matched the phrase");
  assert.equal(highlightFor(mixed, "dev-box"), highlightFor(mixed, "dev-box"), "stable marks for memoised rows");

  // Grep answered everywhere (no SQLite, index empty): the phrase is what matched, and nothing ranks.
  const fallback = describeAnswer(filters, { matches, mode: "regex", hostModes: new Map([["dev-box", "regex"], ["laptop", "regex"]]) });
  assert.equal(ranksByScore(filters, fallback), false);
  assert.deepEqual(marked(segments(line, highlightFor(fallback, "laptop"))), ["webhook retry"]);

  // A regex answer never ranks, even if an older ranked answer is still on screen.
  const regex = { ...filters, regex: true };
  const indexed = new Map([["dev-box", "ranked"], ["laptop", "ranked"]]);
  assert.equal(ranksByScore(regex, describeAnswer(filters, { matches, mode: "ranked", hostModes: indexed })), false);
  // An answer from Newest first's index search ranks as soon as Best match is chosen: same data, new order.
  assert.equal(ranksByScore(filters, describeAnswer({ ...filters, ranked: false }, { matches, mode: "ranked", hostModes: indexed })), true);
});

test("a grep host's names match the phrase while the index host matches words", async () => {
  const { scopeHistory, hostKey } = await load("shared/host-model.ts");
  const { EMPTY_FILTERS } = await load("shared/model.ts");
  const { buildResults, describeAnswer, highlightFor } = await load("shared/results.ts");
  const filters = { ...EMPTY_FILTERS, ranked: true, query: "retry webhook" };
  const rows = [
    // grep found no "retry webhook" here; the name has both words, in the other order.
    ...scopeHistory({ serverId: "dev-box", label: "dev-box" }, census([agent("session", "Webhook retry", 0)])).rows,
    // The index matched this body word by word.
    ...scopeHistory({ serverId: "laptop", label: "laptop" }, census([agent("session", "Notes", 1)])).rows,
    // Nothing searchable here, so the host was not asked: its names follow the requested engine.
    ...scopeHistory({ serverId: "build", label: "build" }, census([{ ...agent("session", "Retry the webhook", 2), transcript: { searchable: false, reason: "unsupported-provider", fileCount: 0 } }])).rows,
  ];
  const matches = new Map([hit(hostKey, "laptop", "session", 3)].map((m) => [m.agentId, m]));
  const shown = describeAnswer(filters, { matches, mode: "regex", hostModes: new Map([["dev-box", "regex"], ["laptop", "ranked"]]) });
  const results = buildResults(rows, filters, { nowMs: NOW, matches, ranked: false, engineFor: (host) => highlightFor(shown, host) });
  assert.deepEqual(results.map((r) => [r.host.id, r.nameMatch]), [["laptop", false], ["build", true]]);
});

test("names match the way the engine that answered matched the transcripts", async () => {
  const { EMPTY_FILTERS, buildQueryMatcher } = await load("shared/model.ts");
  const { describeAnswer, highlightFor } = await load("shared/results.ts");
  const name = "Invoice retry backoff";
  const words = { ...EMPTY_FILTERS, ranked: false, query: "retry invoice" };
  assert.equal(buildQueryMatcher(words)(name), true, "the index matches every word in any order and case");
  assert.equal(buildQueryMatcher({ ...words, query: "retry refund" })(name), false, "every word, not any");
  assert.equal(buildQueryMatcher({ ...words, query: "voice" })(name), false, "words match from their start, as the index tokenises");
  assert.equal(buildQueryMatcher({ ...words, caseSensitive: true })(name), false, "Match case greps the phrase as written");
  assert.equal(buildQueryMatcher({ ...words, caseSensitive: true, query: "Invoice retry" })(name), true);
  assert.equal(buildQueryMatcher({ ...words, caseSensitive: true, query: "invoice retry" })(name), false);
  assert.equal(buildQueryMatcher({ ...words, ranked: true, caseSensitive: true, query: "invoice RETRY" })(name), true, "Best match ignores Match case");
  const grepped = describeAnswer(words, { matches: new Map(), mode: "regex", hostModes: new Map([["dev-box", "regex"]]) });
  assert.equal(buildQueryMatcher(words, highlightFor(grepped, "dev-box"))(name), false, "grep standing in matched the phrase");
});

test("no-result suggestions offer only settings that change what matches", async () => {
  const { EMPTY_FILTERS } = await load("shared/model.ts");
  const { noResultSuggestions } = await load("shared/results.ts");
  assert.deepEqual(noResultSuggestions({ ...EMPTY_FILTERS, ranked: false, caseSensitive: true }), ["ignore-case"]);
  assert.deepEqual(noResultSuggestions({ ...EMPTY_FILTERS, ranked: true, caseSensitive: true }), [], "Best match already ignores case");
  assert.deepEqual(noResultSuggestions({ ...EMPTY_FILTERS, ranked: false, regex: true }), ["literal"]);
  for (const ranked of [false, true]) assert.ok(!noResultSuggestions({ ...EMPTY_FILTERS, ranked }).length, "the sort is never a suggestion");
});

// The screen's state hook with React and the hosts replaced, so the wiring is tested, not mirrored.
async function loadSearchState() {
  const replacements = {
    react: "export const useState=v=>[typeof v==='function'?v():v,()=>{}];export const useRef=v=>({current:v});export const useMemo=f=>f();export const useCallback=f=>f;export const useEffect=()=>{};",
    "./use-history": "export const useHistory=()=>globalThis.__searchFixture.history;",
    "./use-search": "export const isSearchable=q=>q.trim().length>=2;export const useHistorySearch=(hosts,options)=>{globalThis.__searchFixture.asked.push(options);return globalThis.__searchFixture.search;};",
    "./use-index-status": "export const useIndexStatus=()=>null;",
    "./results": "export const SNIPPETS_SHOWN=3;",
  };
  const plugin = { name: "search-state-fixture", setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => args.path === "react" || (args.importer.endsWith(join("client", "search-state.ts")) && args.path in replacements) ? { path: args.path, namespace: "fixture" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({ contents: replacements[args.path], loader: "js" }));
  } };
  return (await load(resolve("client/search-state.ts"), [plugin])).useSearchState;
}

test("a completed host's transcript hits render while another host is still searching", async () => {
  const { scopeHistory, hostKey, mergeSearch } = await load("shared/host-model.ts");
  const useSearchState = await loadSearchState();
  const hosts = ["dev-box", "laptop"].map(serverId => ({ serverId, label: serverId }));
  const rows = hosts.flatMap(host => scopeHistory(host, census([agent("session", "Draft notes", 0)])).rows);
  const result = mergeSearch([{ matches: [hit(hostKey, "dev-box", "session", 4)], searchedAgents: 1, unsearchableAgents: [], durationMs: 1, outputTruncated: false, mode: "ranked" }]);
  globalThis.__searchFixture = {
    history: { rows, successfulHosts: hosts, pendingHosts: [], hosts, data: { projects: [] }, issues: [] }, asked: [],
    search: { waiting: true, matches: new Map(result.matches.map(match => [match.agentId, match])), searchedQuery: "webhook retry", result,
      hostModes: new Map([["dev-box", "ranked"]]), failedAgentIds: new Set([hostKey("laptop", "session")]),
      hostStates: [{ id: "dev-box", state: "done" }, { id: "laptop", state: "searching" }] },
  };
  try {
    const state = useSearchState("webhook retry", NOW);
    assert.equal(state.search.waiting, true);
    assert.deepEqual(state.results.map(row => row.host.id), ["dev-box"], "a slow host cannot hide a completed host's body match");
    assert.equal(state.results[0].nameMatch, false);
    assert.equal(state.highlightFor("dev-box").query, "webhook retry");
  } finally { delete globalThis.__searchFixture; }
});

test("pending hosts can be selected or excluded before their history arrives", async () => {
  const { scopeHistory } = await load("shared/host-model.ts");
  const useSearchState = await loadSearchState();
  const alpha = { serverId: "dev-box", label: "Alpha" }, bravo = { serverId: "laptop", label: "Bravo" };
  globalThis.__searchFixture = {
    history: { rows: scopeHistory(alpha, census([])).rows, successfulHosts: [alpha], pendingHosts: [bravo], hosts: [alpha, bravo], data: { projects: [] }, issues: [] }, asked: [],
    search: { waiting: false, matches: new Map(), searchedQuery: "needle", result: null, hostModes: new Map(), failedAgentIds: new Set(), hostStates: [] },
  };
  try {
    const all = useSearchState("needle", NOW);
    assert.deepEqual(all.options.hosts.map(host => host.id), [alpha.serverId, bravo.serverId], "a pending second host must not hide the Host filter");
    assert.deepEqual(all.pendingHistoryHosts.map(host => host.label), ["Bravo"]);
    all.setHostIds(new Set([alpha.serverId]));
    assert.deepEqual(useSearchState("needle", NOW).pendingHistoryHosts, [], "an excluded host cannot delay a definitive result");
    all.setHostIds(new Set([bravo.serverId]));
    assert.deepEqual(useSearchState("needle", NOW).scopeHostLabels, ["Bravo"]);
  } finally { delete globalThis.__searchFixture; }
});

test("the search screen asks the same engine for either sort and groups what it can rank", async () => {
  const { scopeHistory, hostKey, mergeSearch } = await load("shared/host-model.ts");
  const { EMPTY_FILTERS } = await load("shared/model.ts");
  const useSearchState = await loadSearchState();
  const hosts = [["dev-box", 0, undefined, "regex"], ["laptop", 1, 9, "ranked"]];
  const history = { rows: [], successfulHosts: [], pendingHosts: [], hosts: [], data: { projects: [] }, issues: [] };
  const answers = [];
  for (const [id, days, score, mode] of hosts) {
    history.rows.push(...scopeHistory({ serverId: id, label: id }, census([agent("session", "needle work", days)])).rows);
    history.successfulHosts.push({ serverId: id, label: id });
    history.hosts.push({ serverId: id, label: id });
    answers.push({ matches: [hit(hostKey, id, "session", score)], searchedAgents: 1, unsearchableAgents: [], durationMs: 1, outputTruncated: false, mode });
  }
  const answer = (list, query) => {
    const result = mergeSearch(list);
    return { waiting: false, matches: new Map(result.matches.map((m) => [m.agentId, m])), searchedQuery: query, result, hostModes: new Map(list.map((a) => [JSON.parse(a.matches[0].agentId)[0], a.mode])), failedAgentIds: new Set(), hostStates: [] };
  };
  globalThis.__searchFixture = { history, asked: [], search: answer(answers, "webhook retry") };
  try {
    const state = useSearchState(undefined, NOW);
    const asked = (filters) => { state.setFilters(filters); globalThis.__searchFixture.asked = []; const next = useSearchState(filters.query, NOW); return { next, options: globalThis.__searchFixture.asked.at(-1) }; };
    // `persisted` filters are module state; drive them through setFilters like the screen does.
    const best = asked({ ...EMPTY_FILTERS, ranked: true, query: "webhook retry" });
    const newest = asked({ ...EMPTY_FILTERS, ranked: false, query: "webhook retry" });
    assert.deepEqual({ ...best.options, agentIds: [] }, { ...newest.options, agentIds: [] }, "the hosts get the same question under either sort");
    assert.equal(best.options.mode, "ranked");
    assert.deepEqual(best.next.results.map((r) => r.host.id), ["dev-box", "laptop"], "a mixed answer stays newest first under Best match");
    assert.ok(!best.next.groups.some((g) => g.label === "Best matches"));
    assert.deepEqual([best.next.highlightFor("dev-box").ranked, best.next.highlightFor("laptop").ranked], [false, true], "each host is marked the way it matched");
    assert.equal(asked({ ...EMPTY_FILTERS, ranked: false, caseSensitive: true, query: "needle" }).options.mode, "regex", "Match case under Newest first greps");
    const caseUnderBest = asked({ ...EMPTY_FILTERS, ranked: true, caseSensitive: true, query: "needle" }).options;
    assert.deepEqual([caseUnderBest.mode, caseUnderBest.caseSensitive], ["ranked", false], "Best match ignores Match case, also for grep standing in");

    globalThis.__searchFixture.search = answer([answers[1]], "webhook retry");
    const ranked = asked({ ...EMPTY_FILTERS, ranked: true, query: "webhook retry" }).next;
    assert.deepEqual(ranked.groups.map((g) => g.label), ["Best matches"], "an index-only answer ranks");
    assert.equal(ranked.highlightFor("laptop").ranked, true);

    for (const query of ["", "n"]) {
      const browse = asked({ ...EMPTY_FILTERS, ranked: true, query }).next;
      assert.deepEqual(browse.groups.map((g) => g.label), ["Today", "Yesterday"], `browsing "${query}" is newest first under the default sort`);
      assert.equal(browse.highlightFor("laptop"), null);
    }
  } finally {
    delete globalThis.__searchFixture;
  }
});
