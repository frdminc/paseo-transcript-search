import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import * as React from "react";

const require = createRequire(import.meta.url);
const tick = () => new Promise(resolve => setImmediate(resolve));

function findSwitch(element) {
  if (!element || typeof element !== "object") return null;
  if (element.type === "SettingsSwitch" && element.props.label === "Hide helper agents") return element;
  for (const child of [element.props?.children].flat(Infinity)) {
    const found = findSwitch(child);
    if (found) return found;
  }
  return null;
}

test("saving the helper filter refreshes this host's cached census and search, only on success", async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
  const calls = { census: 0, search: 0, other: 0 };
  let hidden = true, accept = true;
  const settings = { status: "ready", revision: "fixture", values: { showSidebar: true, hideHelperAgents: true }, saving: false,
    async save(values) { if (!accept) return false; hidden = values.hideHelperAgents; return true; },
  };
  let Component;
  const ui = { SettingsSwitch: "SettingsSwitch", SettingsCard: "SettingsCard", SettingsSection: "SettingsSection", SettingsAction: "SettingsAction", SidebarRow: "SidebarRow" };
  const native = { Platform: { OS: "web" }, AppState: {}, StyleSheet: { create: value => value } };
  const built = await build({ entryPoints: ["client/display.tsx"], bundle: true, write: false, platform: "node", format: "cjs", external: ["react", "react-native", "@getpaseo/plugin", "@tanstack/react-query", "zod"] });
  const stubs = {
    react: { ...React, useEffect() {}, useSyncExternalStore(_subscribe, snapshot) { return snapshot(); } },
    "react-native": native,
    "@getpaseo/plugin/client": { useSettings: () => settings },
    "@getpaseo/plugin/client/ui": ui,
    "@tanstack/react-query": { ...require("@tanstack/react-query"), useQueryClient: () => cache },
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(id => id in stubs ? stubs[id] : require(id), module, module.exports);
  const stop = module.exports.contributeDisplay({
    addSidebarHeaderItem() { return () => {}; },
    addCommandCenterItem() { return () => {}; },
    addSettingsScreen(item) { Component = item.Component; return () => {}; },
    subscribe() { return Object.assign(() => {}, { ready: Promise.resolve() }); },
    rpc: async () => settings,
  });
  const observers = [];
  try {
    for (const [name, key] of [["census", ["agents-history", "list", "dev-box", 1]], ["search", ["agents-history", "search", "dev-box", 1, "needle"]], ["other", ["agents-history", "search", "laptop", 1, "needle"]]]) {
      const observer = new QueryObserver(cache, { queryKey: key, queryFn: async () => { calls[name]++; return hidden ? ["conversation"] : ["conversation", "helper"]; } });
      observers.push(observer.subscribe(() => {}));
      await observer.refetch();
    }
    assert.deepEqual(calls, { census: 1, search: 1, other: 1 });
    const control = findSwitch(Component({ theme: { colors: {} }, host: { id: "dev-box" } }));
    assert.ok(control);
    control.props.onValueChange(false);
    await tick(); await tick();
    assert.deepEqual(calls, { census: 2, search: 2, other: 1 }, "saved helper visibility refreshes both keys, keeping the other host untouched");
    assert.deepEqual(cache.getQueryData(["agents-history", "search", "dev-box", 1, "needle"]), ["conversation", "helper"]);
    accept = false;
    control.props.onValueChange(true);
    await tick(); await tick();
    assert.deepEqual(calls, { census: 2, search: 2, other: 1 }, "a failed save must not refresh results as though it succeeded");
    accept = true;
    control.props.onValueChange(true);
    await tick(); await tick();
    assert.deepEqual(calls, { census: 3, search: 3, other: 1 }, "hiding helpers refreshes both caches again");
    assert.deepEqual(cache.getQueryData(["agents-history", "search", "dev-box", 1, "needle"]), ["conversation"]);
  } finally {
    stop(); for (const unsubscribe of observers) unsubscribe(); cache.clear();
  }
});
