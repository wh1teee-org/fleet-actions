import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { cleanupJobTemp, registerJobTemp, validateJobTemp } from "../job-temp-cleanup/job-temp.mjs";

test("job-temp-cleanup validates, registers, and cleans up a parameterized job temp dir", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "fleet-job-tmp-root-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tmpRoot = path.join(base, "tmp");
  mkdirSync(tmpRoot);
  chmodSync(tmpRoot, 0o3730);
  const rootInfo = statSync(tmpRoot);
  const rootMode = rootInfo.mode & 0o7777;

  const jobDir = path.join(tmpRoot, "fleet-job.AbCdEf123456");
  mkdirSync(jobDir);
  chmodSync(jobDir, 0o700);
  writeFileSync(path.join(jobDir, "artifact.txt"), "hello");

  const stateFile = path.join(base, "github.state");
  writeFileSync(stateFile, "");

  assert.equal(
    validateJobTemp(jobDir, {
      root: tmpRoot,
      expectedUid: process.getuid(),
      rootExpectedUid: rootInfo.uid,
      rootExpectedMode: rootMode,
    }),
    jobDir,
  );

  const registered = registerJobTemp({
    jobTmp: jobDir,
    root: tmpRoot,
    stateFile,
    expectedUid: process.getuid(),
    rootExpectedUid: rootInfo.uid,
    rootExpectedMode: rootMode,
  });
  assert.deepEqual(registered, { path: jobDir, root: tmpRoot });
  const stateContent = readFileSync(stateFile, "utf8");
  assert.match(stateContent, new RegExp(`fleet_job_tmp=${jobDir}`));
  assert.match(stateContent, new RegExp(`fleet_job_tmp_root=${tmpRoot}`));

  const cleaned = cleanupJobTemp({
    jobTmp: jobDir,
    root: tmpRoot,
    expectedUid: process.getuid(),
    rootExpectedUid: rootInfo.uid,
    rootExpectedMode: rootMode,
  });
  assert.deepEqual(cleaned, { removed: true, path: jobDir });
  assert.equal(existsSync(jobDir), false);

  // Idempotent if already removed
  const second = cleanupJobTemp({
    jobTmp: jobDir,
    root: tmpRoot,
    expectedUid: process.getuid(),
    rootExpectedUid: rootInfo.uid,
    rootExpectedMode: rootMode,
  });
  assert.deepEqual(second, { removed: false, path: jobDir });
});

test("job-temp-cleanup rejects paths outside the owned namespace", () => {
  assert.throws(
    () => validateJobTemp("/tmp/not-owned", { root: "/tmp/fleet-root" }),
    /outside the owned namespace/,
  );
});
