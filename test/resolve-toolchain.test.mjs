import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { extractPnpmVersion, resolveToolchain } from "../setup-pnpm-toolchain/resolve-toolchain.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function createWorkspace(t, { nodeVersion = "26.15.1", pkg, fleet } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-toolchain-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, ".node-version"), `${nodeVersion}\n`);
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify(
      pkg ?? {
        name: "sample-app",
        private: true,
        engines: { node: nodeVersion, pnpm: "12.18.0" },
        devEngines: {
          runtime: { name: "node", version: nodeVersion, onFail: "error" },
          packageManager: { name: "pnpm", version: "12.18.0", onFail: "error" },
        },
      },
      null,
      2,
    ),
  );
  if (fleet !== undefined) {
    await writeFile(path.join(dir, ".fleet.json"), JSON.stringify(fleet, null, 2));
  }
  return dir;
}

test("resolveToolchain reads native manifests without requiring .fleet.json", async (t) => {
  const workspace = await createWorkspace(t);
  const runnerTemp = await mkdtemp(path.join(os.tmpdir(), "fleet-runner-temp-"));
  t.after(() => rm(runnerTemp, { recursive: true, force: true }));

  const plan = await resolveToolchain({
    workspace,
    env: { RUNNER_TEMP: runnerTemp, HOME: runnerTemp },
  });
  assert.equal(plan.nodeVersion, "26.15.1");
  assert.equal(plan.pnpmVersion, "12.18.0");
  assert.equal(plan.corepackVersion, "0.36.0");
  assert.equal(plan.cacheProfile, "ephemeral-hosted");
  assert.equal(plan.enableGlobalVirtualStore, false);
  assert.equal(plan.shared, false);
  assert.equal(plan.storeDir, path.join(runnerTemp, "pnpm-store"));
});

test("resolveToolchain honors .fleet.json overrides.corepack and self-hosted runner env vars", async (t) => {
  const workspace = await createWorkspace(t, {
    fleet: {
      schemaVersion: 3,
      cacheProfile: "self-hosted-shared",
      overrides: { corepack: "0.37.1" },
    },
  });
  const runnerTemp = await mkdtemp(path.join(os.tmpdir(), "fleet-runner-temp-"));
  t.after(() => rm(runnerTemp, { recursive: true, force: true }));

  const plan = await resolveToolchain({
    workspace,
    env: {
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TEMP: runnerTemp,
      FLEET_PNPM_STORE_DIR: "/tmp/shared-cache/pnpm/store-views/1001",
      FLEET_PNPM_PHYSICAL_STORE_DIR: "/tmp/shared-cache/pnpm/store",
      FLEET_COREPACK_HOME: "/tmp/shared-cache/pnpm/corepack",
    },
  });
  assert.equal(plan.corepackVersion, "0.37.1");
  assert.equal(plan.effectiveMode, "self-hosted-shared");
  assert.equal(plan.enableGlobalVirtualStore, true);
  assert.equal(plan.shared, true);
  assert.equal(plan.storeDir, "/tmp/shared-cache/pnpm/store-views/1001");
  assert.equal(plan.physicalStoreDir, "/tmp/shared-cache/pnpm/store");
  assert.equal(plan.corepackHome, "/tmp/shared-cache/pnpm/corepack");
});

test("resolveToolchain degrades custom self-hosted cacheProfile cleanly on GitHub-hosted runners", async (t) => {
  const workspace = await createWorkspace(t, {
    fleet: {
      schemaVersion: 3,
      cacheProfile: "custom-shared-profile",
    },
  });
  const runnerTemp = await mkdtemp(path.join(os.tmpdir(), "fleet-runner-temp-"));
  t.after(() => rm(runnerTemp, { recursive: true, force: true }));

  const plan = await resolveToolchain({
    workspace,
    env: { RUNNER_ENVIRONMENT: "github-hosted", RUNNER_TEMP: runnerTemp },
  });
  assert.equal(plan.cacheProfile, "ephemeral-hosted");
  assert.equal(plan.effectiveMode, "ephemeral-hosted");
  assert.equal(plan.shared, false);
});

test("extractPnpmVersion supports legacy packageManager fallback and rejects conflicts", () => {
  assert.equal(
    extractPnpmVersion({
      packageManager: `pnpm@12.28.0+sha512.${"a".repeat(128)}`,
    }),
    "12.28.0",
  );
  assert.throws(
    () =>
      extractPnpmVersion({
        packageManager: "pnpm@12.18.0",
        devEngines: { packageManager: { name: "pnpm", version: "12.28.0", onFail: "error" } },
      }),
    /conflicts with devEngines\.packageManager/,
  );
});

test("resolveToolchain rejects Node version mismatch between .node-version and package.json", async (t) => {
  const workspace = await createWorkspace(t, {
    nodeVersion: "26.15.1",
    pkg: {
      name: "mismatch",
      engines: { node: "24.21.0" },
      devEngines: { packageManager: { name: "pnpm", version: "12.18.0", onFail: "error" } },
    },
  });
  await assert.rejects(
    resolveToolchain({ workspace, env: { RUNNER_TEMP: os.tmpdir() } }),
    /engines\.node mismatch/,
  );
});

test("bootstrap-pnpm.sh --plan-only produces JSON plan using runner env vars", async (t) => {
  const workspace = await createWorkspace(t, {
    fleet: { schemaVersion: 3, cacheProfile: "self-hosted-shared" },
  });
  const runnerTemp = await mkdtemp(path.join(os.tmpdir(), "fleet-boot-temp-"));
  t.after(() => rm(runnerTemp, { recursive: true, force: true }));

  const { stdout } = await execFileAsync(
    "bash",
    [path.join(ROOT, "setup-pnpm-toolchain/bootstrap-pnpm.sh")],
    {
      env: {
        ...process.env,
        FLEET_BOOTSTRAP_PLAN_ONLY: "1",
        FLEET_CACHE_PROFILE: "self-hosted-shared",
        FLEET_COREPACK_VERSION: "0.36.0",
        FLEET_NODE_VERSION: "26.15.1",
        FLEET_PACKAGE_MANAGER: "pnpm@12.18.0",
        FLEET_PNPM_VERSION: "12.18.0",
        FLEET_WORKSPACE: workspace,
        RUNNER_ENVIRONMENT: "self-hosted",
        RUNNER_TEMP: runnerTemp,
        FLEET_PNPM_STORE_DIR: "/tmp/cache/pnpm/store-views/1000",
        FLEET_PNPM_PHYSICAL_STORE_DIR: "/tmp/cache/pnpm/store",
        FLEET_COREPACK_HOME: "/tmp/cache/pnpm/corepack",
      },
    },
  );
  const plan = JSON.parse(stdout);
  assert.equal(plan.effectiveMode, "self-hosted-shared");
  assert.equal(plan.storeDir, "/tmp/cache/pnpm/store-views/1000");
  assert.equal(plan.physicalStoreDir, "/tmp/cache/pnpm/store");
  assert.equal(plan.enableGlobalVirtualStore, true);
});

test("resolveToolchain and bootstrap-pnpm.sh discover shared sibling corepack when runner omits FLEET_COREPACK_HOME", async (t) => {
  const nodeVersion = process.versions.node;
  const workspace = await createWorkspace(t, {
    nodeVersion,
    fleet: { schemaVersion: 3, cacheProfile: "work-pc-trusted" },
  });
  const cacheRoot = await mkdtemp(path.join(os.tmpdir(), "fleet-shared-cache-"));
  const runnerTemp = await mkdtemp(path.join(os.tmpdir(), "fleet-shared-temp-"));
  const binDir = await mkdtemp(path.join(os.tmpdir(), "fleet-shared-bin-"));
  const githubEnv = path.join(runnerTemp, "github.env");
  const githubPath = path.join(runnerTemp, "github.path");
  t.after(() =>
    Promise.all([
      rm(cacheRoot, { recursive: true, force: true }),
      rm(runnerTemp, { recursive: true, force: true }),
      rm(binDir, { recursive: true, force: true }),
    ]),
  );

  const physicalStore = path.join(cacheRoot, "pnpm", "store");
  const sharedCorepack = path.join(cacheRoot, "pnpm", "corepack");
  const uidView = path.join(cacheRoot, "pnpm", "store-views", String(process.getuid()));
  await Promise.all([
    mkdir(physicalStore, { recursive: true }),
    mkdir(sharedCorepack, { recursive: true }),
    mkdir(uidView, { recursive: true }),
    writeFile(githubEnv, ""),
    writeFile(githubPath, ""),
  ]);

  const plan = await resolveToolchain({
    workspace,
    env: {
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TEMP: runnerTemp,
      CACHE_PHYSICAL_ROOT: cacheRoot,
      PNPM_CONFIG_STORE_DIR: physicalStore,
      FLEET_CACHE_PROFILE_OVERRIDE: "work-pc-trusted",
    },
  });
  assert.equal(plan.effectiveMode, "self-hosted-shared");
  assert.equal(plan.corepackHome, sharedCorepack);
  assert.equal(plan.storeDir, physicalStore);

  const mockBootstrap = path.join(binDir, "mock-pnpm-bootstrap");
  await writeFile(
    mockBootstrap,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'test "${1:-}" = "--access-only"',
      `test "$COREPACK_HOME" = ${JSON.stringify(sharedCorepack)}`,
      `test "$STORE_DIR" = ${JSON.stringify(physicalStore)}`,
    ].join("\n") + "\n",
  );
  await chmod(mockBootstrap, 0o755);

  const mockCorepack = path.join(binDir, "corepack");
  await writeFile(
    mockCorepack,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'if [[ "${1:-}" == "--version" ]]; then echo "0.36.0"; exit 0; fi',
      'if [[ "${1:-}" == "pnpm@12.18.0" && "${2:-}" == "--version" ]]; then echo "12.18.0"; exit 0; fi',
      "exit 1",
    ].join("\n") + "\n",
  );
  await chmod(mockCorepack, 0o755);

  await execFileAsync(
    "bash",
    [path.join(ROOT, "setup-pnpm-toolchain/bootstrap-pnpm.sh")],
    {
      env: {
        PATH: `${binDir}:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        HOME: runnerTemp,
        RUNNER_ENVIRONMENT: "self-hosted",
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: githubEnv,
        GITHUB_PATH: githubPath,
        CACHE_PHYSICAL_ROOT: cacheRoot,
        PNPM_CONFIG_STORE_DIR: physicalStore,
        FLEET_PNPM_BOOTSTRAP: mockBootstrap,
        FLEET_CACHE_PROFILE: "work-pc-trusted",
        FLEET_COREPACK_VERSION: "0.36.0",
        FLEET_NODE_VERSION: nodeVersion,
        FLEET_PACKAGE_MANAGER: "pnpm@12.18.0",
        FLEET_PNPM_VERSION: "12.18.0",
        FLEET_WORKSPACE: workspace,
      },
    },
  );

  const envContents = await readFile(githubEnv, "utf8");
  assert.match(envContents, new RegExp(`^COREPACK_HOME=${sharedCorepack}$`, "m"));
  assert.match(envContents, new RegExp(`^FLEET_PNPM_STORE_DIR=${uidView}$`, "m"));
  assert.match(envContents, new RegExp(`^FLEET_PNPM_PHYSICAL_STORE_DIR=${physicalStore}$`, "m"));

  const failingBootstrap = path.join(binDir, "failing-bootstrap");
  await writeFile(failingBootstrap, "#!/usr/bin/env bash\nexit 1\n");
  await chmod(failingBootstrap, 0o755);
  await assert.rejects(
    execFileAsync(
      "bash",
      [path.join(ROOT, "setup-pnpm-toolchain/bootstrap-pnpm.sh")],
      {
        env: {
          PATH: `${binDir}:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          HOME: runnerTemp,
          RUNNER_ENVIRONMENT: "self-hosted",
          RUNNER_TEMP: runnerTemp,
          GITHUB_ENV: githubEnv,
          GITHUB_PATH: githubPath,
          CACHE_PHYSICAL_ROOT: cacheRoot,
          PNPM_CONFIG_STORE_DIR: physicalStore,
          FLEET_PNPM_BOOTSTRAP: failingBootstrap,
          FLEET_CACHE_PROFILE: "work-pc-trusted",
          FLEET_COREPACK_VERSION: "0.36.0",
          FLEET_NODE_VERSION: nodeVersion,
          FLEET_PACKAGE_MANAGER: "pnpm@12.18.0",
          FLEET_PNPM_VERSION: "12.18.0",
          FLEET_WORKSPACE: workspace,
        },
      },
    ),
    (error) => {
      assert.match(error.stderr, /bootstrap-pnpm: host bootstrap failed \(exit=1/);
      return true;
    },
  );
});
