import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  LOCK_BASENAME,
  prepareCanonicalLock,
  runWithCanonicalLock,
  withCanonicalLock,
} from "../setup-pnpm-deps/pnpm-store-lock.mjs";

test("prepareCanonicalLock and withCanonicalLock work in isolated mode", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fleet-lock-isolated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeDir = path.join(root, "store");
  mkdirSync(storeDir, { mode: 0o700 });
  const githubEnv = path.join(root, "github.env");
  writeFileSync(githubEnv, "");

  const prepared = prepareCanonicalLock({
    policy: "isolated",
    storeDir,
    githubEnv,
  });
  assert.equal(prepared.lockRoot, path.join(storeDir, ".fleet-locks"));
  assert.equal(prepared.lockFile, path.join(storeDir, ".fleet-locks", LOCK_BASENAME));
  const envText = readFileSync(githubEnv, "utf8");
  assert.match(envText, /FLEET_PNPM_LOCK_POLICY=isolated/);

  let ran = false;
  const value = withCanonicalLock(
    {
      policy: "isolated",
      lockRoot: prepared.lockRoot,
      lockFile: prepared.lockFile,
      flockBin: "/usr/bin/flock",
      spawnSyncImpl: () => ({ status: 0 }),
    },
    () => {
      ran = true;
      return "ok";
    },
  );
  assert.equal(ran, true);
  assert.equal(value, "ok");
});

test("prepareCanonicalLock enforces parameterized system lock root metadata", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fleet-lock-system-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "pnpm");
  const physicalStore = path.join(systemRoot, "store");
  mkdirSync(physicalStore, { recursive: true });
  chmodSync(systemRoot, 0o2775);
  chmodSync(physicalStore, 0o2775);
  const githubEnv = path.join(root, "github.env");
  writeFileSync(githubEnv, "");
  const info = statSync(systemRoot);
  const aclText = [
    "group::rwx",
    "group:ci-cache:rwx",
    "mask::rwx",
    "default:group::rwx",
    "default:group:ci-cache:rwx",
    "default:mask::rwx",
  ].join("\n");

  const prepared = prepareCanonicalLock({
    policy: "system",
    storeDir: physicalStore,
    githubEnv,
    systemLockRoot: systemRoot,
    expectedUid: info.uid,
    expectedGid: info.gid,
    aclText,
    metadataOverride: { uid: info.uid, gid: info.gid, mode: 0o042775 },
    storeMetadataOverride: { uid: info.uid, gid: info.gid, mode: 0o042775 },
  });
  assert.equal(prepared.lockRoot, systemRoot);
  assert.match(readFileSync(githubEnv, "utf8"), new RegExp(`FLEET_PNPM_LOCK_SYSTEM_ROOT=${systemRoot}`));
});

test("runWithCanonicalLock returns command exit status cleanly", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fleet-lock-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeDir = path.join(root, "store");
  mkdirSync(storeDir, { mode: 0o700 });
  const githubEnv = path.join(root, "github.env");
  writeFileSync(githubEnv, "");
  const prepared = prepareCanonicalLock({ policy: "isolated", storeDir, githubEnv });

  const status = runWithCanonicalLock({
    policy: "isolated",
    lockRoot: prepared.lockRoot,
    lockFile: prepared.lockFile,
    flockBin: "/usr/bin/flock",
    command: ["echo", "hello"],
    spawnSyncImpl: () => ({ status: 0 }),
  });
  assert.equal(status, 0);
});
