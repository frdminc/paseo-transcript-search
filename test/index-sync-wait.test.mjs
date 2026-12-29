import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
const require = createRequire(import.meta.url);

test("sync waits time out or cancel without stopping shared indexing, and release abort listeners", { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-sync-wait-"));
  const previous = process.env.PASEO_AGENTS_HISTORY_DB;
  const originalGate = globalThis.__transcriptSyncGate;
  process.env.PASEO_AGENTS_HISTORY_DB = join(root, "index.sqlite");
  let release;
  globalThis.__transcriptSyncGate = new Promise(resolve => { release = () => resolve({ projects: [], workspaces: [], agents: [] }); });
  let indexer;
  // The production timeout is intentionally unref'ed; this represents the daemon's live transport.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const bundled = await build({ entryPoints: ["server/indexer.ts"], bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"], plugins: [{
      name: "paused-census",
      setup(builder) { builder.onLoad({ filter: /[\\/]server[\\/]census\.ts$/ }, () => ({ contents: `
        export const loadCensusRecords = () => globalThis.__transcriptSyncGate;
        export const buildWorkspaceLookup = () => new Map();
        export const resolveWorkspace = () => null;
        export const mapWithConcurrency = async () => [];
      `, loader: "js" })); },
    }] });
    const module = { exports: {} };
    new Function("require", "module", "exports", bundled.outputFiles[0].text)(require, module, module.exports);
    indexer = module.exports;
    indexer.requestSync("paused fixture");
    assert.equal(indexer.getIndexStatus().state, "planning");
    assert.equal(indexer.syncIfDue("duplicate request"), false, "a running sync is shared without requesting a redundant run");
    const cancelled = new AbortController();
    const pending = indexer.waitForSync(1000, cancelled.signal);
    assert.equal(getEventListeners(cancelled.signal, "abort").length, 1);
    cancelled.abort(); await pending;
    assert.equal(getEventListeners(cancelled.signal, "abort").length, 0);
    assert.equal(indexer.getIndexStatus().state, "planning", "query cancellation leaves shared sync alive");
    const timedOut = new AbortController();
    await indexer.waitForSync(10, timedOut.signal);
    assert.equal(getEventListeners(timedOut.signal, "abort").length, 0);
    assert.equal(indexer.getIndexStatus().state, "planning", "the wait budget expires before the sync finishes");
    release(); await indexer.waitForSync(1000);
    assert.equal(indexer.getIndexStatus().state, "idle");
    assert.equal(indexer.getIndexStatus().stale, false);
    assert.equal(indexer.syncIfDue("inside cooldown"), false);
  } finally {
    release(); await indexer?.stopIndexer(); clearInterval(keepAlive);
    if (previous === undefined) delete process.env.PASEO_AGENTS_HISTORY_DB; else process.env.PASEO_AGENTS_HISTORY_DB = previous;
    if (originalGate === undefined) delete globalThis.__transcriptSyncGate; else globalThis.__transcriptSyncGate = originalGate;
    await rm(root, { recursive: true, force: true });
  }
});
