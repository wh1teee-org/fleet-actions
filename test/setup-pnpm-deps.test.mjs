import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadDependencyMaterialization,
  orchestrateDependencyInstall,
  parseBooleanInput,
  prepareDependencyEnvironment,
} from "../setup-pnpm-deps/install.mjs";

test("parseBooleanInput accepts strict true/false only", () => {
  assert.equal(parseBooleanInput("true"), true);
  assert.equal(parseBooleanInput("false"), false);
  assert.throws(() => parseBooleanInput("yes"), /must be true or false/);
});

test("loadDependencyMaterialization returns clean defaults when unconfigured", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-deps-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await loadDependencyMaterialization(dir, {});
  assert.deepEqual(config, {
    adapter: null,
    requireRtk: false,
    prunePolicy: "never",
    repairPolicy: "none",
  });
});

test("loadDependencyMaterialization rejects symlink and escaping adapters", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-deps-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "real.mjs"), "");
  await symlink(path.join(dir, "real.mjs"), path.join(dir, "link.mjs"));

  await assert.rejects(
    loadDependencyMaterialization(dir, { adapter: "../outside.mjs" }),
    /not canonical/,
  );
  await assert.rejects(
    loadDependencyMaterialization(dir, { adapter: "link.mjs" }),
    /regular non-symlink file/,
  );
});

test("orchestrateDependencyInstall runs offline-only install without adapter", () => {
  const calls = [];
  orchestrateDependencyInstall({
    workspace: "/tmp/ws",
    config: { adapter: null, requireRtk: false, prunePolicy: "never", repairPolicy: "none" },
    cacheProfile: "ephemeral-hosted",
    networkPolicy: "offline-only",
    runLocked(command) {
      calls.push(command);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(calls, [["pnpm", "install", "--offline", "--frozen-lockfile"]]);
});

test("orchestrateDependencyInstall runs adapter prepare, verify, repair, prune, and report", () => {
  const calls = [];
  let verifyAttempts = 0;
  orchestrateDependencyInstall({
    workspace: "/tmp/ws",
    config: {
      adapter: "/tmp/ws/adapter.mjs",
      requireRtk: true,
      prunePolicy: "on-verify-failure",
      repairPolicy: "reinstall-once",
    },
    cacheProfile: "self-hosted-shared",
    networkPolicy: "prefer-offline",
    checkRtk: () => 0,
    runLocked(command) {
      calls.push(command);
      if (command[2] === "verify") {
        verifyAttempts += 1;
        return verifyAttempts === 1 ? 1 : 0;
      }
      return 0;
    },
  });
  assert.deepEqual(
    calls.map((c) => (c[0] === "pnpm" ? c.join(" ") : c[2])),
    [
      "prepare",
      "pnpm install --frozen-lockfile --prefer-offline",
      "verify",
      "prune",
      "prepare",
      "pnpm install --frozen-lockfile --prefer-offline",
      "verify",
      "report",
    ],
  );
});

test("prepareDependencyEnvironment invokes adapter when configured", () => {
  const modes = [];
  prepareDependencyEnvironment({
    config: { adapter: "/tmp/ws/adapter.mjs" },
    runAdapter(mode) {
      modes.push(mode);
      return 0;
    },
  });
  assert.deepEqual(modes, ["prepare-environment"]);
});
