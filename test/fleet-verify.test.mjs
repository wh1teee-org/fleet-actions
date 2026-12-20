import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseCatalogVersion, verifyRuntimeContract } from "../packages/fleet/src/verify.mjs";
import { verifyNodeRuntime } from "../packages/fleet/src/verify-node-runtime.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function buildCleanRepo(t, { nodeVersion = process.versions.node, pnpmVersion = "12.18.0" } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-verify-repo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, ".node-version"), `${nodeVersion}\n`);
  await writeFile(path.join(dir, ".nvmrc"), `${nodeVersion}\n`);
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "clean-consumer",
        private: true,
        engines: { node: nodeVersion, pnpm: pnpmVersion },
        devEngines: {
          runtime: { name: "node", version: nodeVersion, onFail: "error" },
          packageManager: { name: "pnpm", version: pnpmVersion, onFail: "error" },
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(dir, ".fleet.json"),
    JSON.stringify(
      {
        schemaVersion: 3,
        repository: "wh1teee-org/sample-consumer",
        integrationBranch: "main",
        cacheProfile: "self-hosted-shared",
        turboTeam: "repo-sample",
        overrides: { node: nodeVersion, pnpm: pnpmVersion },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(dir, "pnpm-workspace.yaml"),
    [
      "packages:",
      "  - apps/*",
      `nodeVersion: ${nodeVersion}`,
      "trustPolicy: no-downgrade",
      "minimumReleaseAge: 1440",
      "strictDepBuilds: true",
      "trustLockfile: false",
      "enableGlobalVirtualStore: true",
      "catalogs:",
      "  typescript-cli:",
      "    tsrs: 7.1.0",
      "  typescript-api:",
      "    typescript: npm:@typescript/typescript6@6.0.2",
      "",
    ].join("\n"),
  );
  await mkdir(path.join(dir, "apps/web"), { recursive: true });
  await writeFile(
    path.join(dir, "apps/web/package.json"),
    JSON.stringify({ name: "@sample/web", engines: { node: nodeVersion } }),
  );
  await writeFile(
    path.join(dir, "apps/web/Dockerfile"),
    `ARG NODE_VERSION=${nodeVersion}\nARG PNPM_VERSION=${pnpmVersion}\nFROM node:\${NODE_VERSION}-alpine\n`,
  );
  return dir;
}

test("verifyRuntimeContract passes on a clean zero-lock Fleet vNext repository", async (t) => {
  const dir = await buildCleanRepo(t);
  const result = verifyRuntimeContract(dir, { requireInstalled: false });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.nodeVersion, process.versions.node);
  assert.equal(result.pnpmVersion, "12.18.0");
  assert.equal(result.tsrsVersion, "7.1.0");
  assert.equal(result.typescriptApiVersion, "6.0.2");
});

test("verifyRuntimeContract dynamically validates installed tsrs CLI and typescript API separation", async (t) => {
  const dir = await buildCleanRepo(t);
  const tsrsDir = path.join(dir, "node_modules/tsrs");
  const tsDir = path.join(dir, "node_modules/typescript");
  await mkdir(path.join(tsrsDir, "bin"), { recursive: true });
  await mkdir(tsDir, { recursive: true });
  await writeFile(
    path.join(tsrsDir, "bin/tsrs"),
    '#!/usr/bin/env node\nconsole.log("Version 7.1.0 (tsrs 7.1.0)");\n',
  );
  await chmod(path.join(tsrsDir, "bin/tsrs"), 0o755);
  await writeFile(
    path.join(tsrsDir, "package.json"),
    JSON.stringify({ name: "tsrs", version: "7.1.0", bin: { tsrs: "./bin/tsrs" } }),
  );
  await writeFile(
    path.join(tsDir, "package.json"),
    JSON.stringify({ name: "@typescript/typescript6", version: "6.0.2", main: "index.cjs" }),
  );
  await writeFile(
    path.join(tsDir, "index.cjs"),
    'exports.version = "6.0.3"; exports.createProgram = () => ({});\n',
  );

  const result = verifyRuntimeContract(dir, { requireInstalled: true });
  assert.equal(result.ok, true, result.errors.join("; "));
});

test("verifyRuntimeContract detects drift in Dockerfiles, workspace supply-chain policy, and legacy lockfiles", async (t) => {
  const dir = await buildCleanRepo(t);
  await writeFile(
    path.join(dir, "apps/web/Dockerfile"),
    "ARG NODE_VERSION=20.0.0\nFROM node:20\n",
  );
  await mkdir(path.join(dir, ".fleet"), { recursive: true });
  await writeFile(path.join(dir, ".fleet/lock.json"), "{}\n");
  await writeFile(
    path.join(dir, "pnpm-workspace.yaml"),
    "packages: []\ntrustLockfile: true\nminimumReleaseAge: 60\n",
  );

  const result = verifyRuntimeContract(dir, { requireInstalled: false });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("legacy .fleet/lock.json")));
  assert.ok(result.errors.some((e) => e.includes("NODE_VERSION=20.0.0")));
  assert.ok(result.errors.some((e) => e.includes("minimumReleaseAge >= 1440")));
  assert.ok(result.errors.some((e) => e.includes("must not enable trustLockfile")));
});

test("fleet-verify CLI executes end-to-end with --mode all --json", async (t) => {
  const dir = await buildCleanRepo(t);
  const { stdout } = await execFileAsync(process.execPath, [
    path.join(ROOT, "packages/fleet/bin/fleet-verify.mjs"),
    "--mode",
    "all",
    "--repo-root",
    dir,
    "--json",
  ]);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.runtime.ok, true);
  assert.equal(parsed.contract.ok, true);
});

test("verifyNodeRuntime fails closed on mismatched runtime", async (t) => {
  const dir = await buildCleanRepo(t, { nodeVersion: "26.15.1" });
  const result = verifyNodeRuntime(dir, "24.21.0");
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /expected 26\.15\.1, got 24\.21\.0/);
});

test("parseCatalogVersion reads both named catalogs and default catalog", () => {
  assert.equal(
    parseCatalogVersion("catalog:\n  tsrs: 7.1.0\n", "tsrs", "typescript-cli"),
    "7.1.0",
  );
  assert.equal(
    parseCatalogVersion(
      "catalogs:\n  typescript-api:\n    typescript: 'npm:@typescript/typescript6@6.0.2'\n",
      "typescript",
      "typescript-api",
    ),
    "6.0.2",
  );
});
