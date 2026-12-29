import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";

const require = createRequire(import.meta.url);

async function loadRestoreAgent() {
  const built = await build({
    entryPoints: ["server/restore-agent.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["@getpaseo/plugin", "@getpaseo/plugin/server"],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

test("restoreArchivedAgent reloads an archived agent through the SDK without spawning a CLI", async () => {
  const { restoreArchivedAgent } = await loadRestoreAgent();
  const calls = [];
  const paseo = {
    agents: {
      ref(id) {
        return {
          async refresh() {
            calls.push(["refresh", id]);
            return { agent: { id, archivedAt: "2026-10-02T00:00:00Z" } };
          },
          async reload() {
            calls.push(["reload", id]);
            return { agent: { id, archivedAt: null } };
          },
        };
      },
    },
  };

  await restoreArchivedAgent("agent-1", paseo);
  assert.deepEqual(calls, [["refresh", "agent-1"], ["reload", "agent-1"]]);
});

test("restoreArchivedAgent skips reload when the agent is already active and throws when missing", async () => {
  const { restoreArchivedAgent } = await loadRestoreAgent();
  let reloaded = false;
  const activePaseo = {
    agents: {
      ref(id) {
        return {
          async refresh() {
            return { agent: { id, archivedAt: null } };
          },
          async reload() {
            reloaded = true;
            return null;
          },
        };
      },
    },
  };

  await restoreArchivedAgent("agent-active", activePaseo);
  assert.equal(reloaded, false);

  const missingPaseo = {
    agents: {
      ref() {
        return {
          async refresh() {
            return null;
          },
          async reload() {
            reloaded = true;
            return null;
          },
        };
      },
    },
  };

  await assert.rejects(() => restoreArchivedAgent("agent-missing", missingPaseo), /Agent no longer exists/);
  assert.equal(reloaded, false);
});

test("restoreArchivedAgent coalesces concurrent restores for the same agent and clears failed attempts", async () => {
  const { restoreArchivedAgent } = await loadRestoreAgent();
  let attempts = 0;
  let releaseReload;
  const paseo = {
    agents: {
      ref(id) {
        return {
          async refresh() {
            return { agent: { id, archivedAt: "2026-10-02T00:00:00Z" } };
          },
          async reload() {
            attempts += 1;
            if (attempts === 1) {
              await new Promise((resolve) => { releaseReload = resolve; });
              throw new Error("transient failure");
            }
            return { agent: { id, archivedAt: null } };
          },
        };
      },
    },
  };

  const first = restoreArchivedAgent("agent-1", paseo);
  const second = restoreArchivedAgent("agent-1", paseo);
  assert.equal(first, second);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseReload();
  await assert.rejects(() => first, /transient failure/);
  assert.equal(attempts, 1);

  await restoreArchivedAgent("agent-1", paseo);
  assert.equal(attempts, 2);
});
