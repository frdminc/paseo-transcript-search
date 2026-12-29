import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
async function load(entry) {
  const built = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "cjs" });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

test("pending history hosts stay visible until their first response returns", async () => {
  const { pendingHistoryHosts, selectedHistoryHosts } = await load("client/history-load-state.ts");
  const hosts = [
    { serverId: "host-alpha", label: "Alpha" },
    { serverId: "host-bravo", label: "Bravo" },
    { serverId: "host-charlie", label: "Charlie" },
  ];
  const pending = pendingHistoryHosts(hosts, [
    { data: { rows: [] }, isError: false },
    { data: undefined, isError: false },
    { data: undefined, isError: true },
  ]);

  assert.deepEqual(pending.map((host) => host.label), ["Bravo"], "a completed host and a failed host are not loading");
  assert.deepEqual(selectedHistoryHosts(pending, new Set()).map((host) => host.serverId), ["host-bravo"], "all-host scope keeps the pending host");
  assert.deepEqual(selectedHistoryHosts(pending, new Set(["host-bravo"])).map((host) => host.serverId), ["host-bravo"], "a selected pending host stays in scope");
  assert.deepEqual(selectedHistoryHosts(pending, new Set(["host-alpha"])), [], "a different selected host hides unrelated loading state");
});

test("a background refresh with cached history is not a first-load state", async () => {
  const { pendingHistoryHosts } = await load("client/history-load-state.ts");
  const pending = pendingHistoryHosts(
    [{ serverId: "host-bravo", label: "Bravo" }],
    [{ data: { rows: [] }, isError: false }],
  );
  assert.deepEqual(pending, []);
});

test("the status names a pending host and retains the count of partial results", async () => {
  const built = await build({
    entryPoints: ["client/states.tsx"], bundle: true, write: false, platform: "node", format: "cjs",
    external: ["react-native", "react/jsx-runtime", "@getpaseo/plugin/client/ui", "./kit", "./motion", "./use-history"],
  });
  const module = { exports: {} };
  const stubs = { "react-native": { View: "View", Text: "Text" }, "./kit": { text: () => ({}) },
    "./motion": {}, "./use-history": {}, "@getpaseo/plugin/client/ui": {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(id => stubs[id] ?? require(id), module, module.exports);
  const { StatusLine } = module.exports;
  const props = {
    theme: { colors: {} }, sessions: 5, hosts: ["Alpha", "Bravo"], query: "needle", searching: true,
    hostStates: [{ id: "a", label: "Alpha", state: "done", count: 0 }, { id: "b", label: "Bravo", state: "loading", count: 0 }],
  };
  const summary = results => StatusLine({ ...props, results }).props.children[0].props.children[0].props.children;
  assert.match(summary(0), /Loading sessions from Bravo/);
  assert.match(summary(2), /2 sessions mention/);
});
