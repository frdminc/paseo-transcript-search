import assert from "node:assert/strict";
import test from "node:test";
import { fakeDaemon } from "./fake-daemon.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

test("grep diagnostics distinguish BSD and GNU regex errors from file failures", { skip: process.platform === "win32" && "The executable diagnostic fixture uses a POSIX shebang" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-grep-errors-"));
  const keys = ["PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENTS_HISTORY_GREP", "GREP_FIXTURE_DIAGNOSTIC"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.PASEO_HOME = join(root, "paseo");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.CODEX_HOME = join(root, "codex");
    const agents = join(process.env.PASEO_HOME, "daemon", "agents", "fixture");
    const project = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-fixture");
    await mkdir(agents, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(join(agents, "demo.json"), JSON.stringify({ id: "demo", provider: "claude", cwd: "/fixture", createdAt: "2026-10-01T00:00:00Z", persistence: { sessionId: "demo" } }));
    await writeFile(join(project, "demo.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "a searchable message" } }) + "\n");
    const executable = join(root, "grep-fixture");
    await writeFile(executable, "#!/usr/bin/env node\nprocess.stderr.write(process.env.GREP_FIXTURE_DIAGNOSTIC + '\\n');process.exit(2);\n", { mode: 0o755 });
    process.env.AGENTS_HISTORY_GREP = executable;
    const built = await build({ stdin: { contents: `export * from "./server/search.ts"; import * as all from "./server/search.ts"; export default all.default; export { connectDaemon } from "./server/daemon";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", external: ["@getpaseo/plugin", "zod"] });
    const module = { exports: {} };
    new Function("require", "module", "exports", built.outputFiles[0].text)(require, module, module.exports);
    module.exports.connectDaemon(fakeDaemon());
    const cases = [
      ["grep: brackets ([ ]) not balanced", "invalid-regex"],
      ["grep: parentheses not balanced", "invalid-regex"],
      ["grep: empty (sub)expression", "invalid-regex"],
      ["grep: Unmatched [, [^, [:, [., or [=", "invalid-regex"],
      ["grep: /fixture/data.jsonl: Permission denied", "grep-failed"],
      ["grep: /fixture/data.jsonl: No such file or directory", "grep-failed"],
    ];
    for (const [diagnostic, code] of cases) await t.test(diagnostic, async () => {
      process.env.GREP_FIXTURE_DIAGNOSTIC = diagnostic;
      const result = await module.exports.runSearch({ agentIds: ["demo"], query: "[", mode: "regex", regex: true, caseSensitive: false, perAgentLimit: 3 });
      assert.equal(result.error?.code, code);
      assert.equal(result.error.message, diagnostic.replace(/^grep:\s*/, ""));
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
