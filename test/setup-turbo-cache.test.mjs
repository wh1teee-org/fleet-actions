import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveTurboCache } from "../setup-turbo-cache/resolve-turbo-cache.mjs";

test("resolveTurboCache supports local-only mode without requiring remote secrets", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-turbo-local-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, ".fleet.json"),
    JSON.stringify({ schemaVersion: 3, turboTeam: "repo-sample" }),
  );
  const plan = await resolveTurboCache({
    workspace: dir,
    env: { FLEET_TURBO_LOCAL_ONLY: "1" },
  });
  assert.equal(plan.remoteMode, "local-only");
  assert.equal(plan.apiUrl, null);
  assert.equal(plan.cacheDir, path.join(dir, ".turbo/cache"));
});

test("resolveTurboCache validates token + signature key in read-write mode", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-turbo-rw-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    path.join(dir, ".fleet.json"),
    JSON.stringify({
      schemaVersion: 3,
      turbo: { team: "repo-sample", apiPort: 9084 },
    }),
  );

  await assert.rejects(
    resolveTurboCache({ workspace: dir, env: {} }),
    /TURBO_TOKEN must be a non-empty/,
  );

  const plan = await resolveTurboCache({
    workspace: dir,
    env: {
      TURBO_TOKEN: "test-token",
      TURBO_REMOTE_CACHE_SIGNATURE_KEY: "test-sig-key",
    },
  });
  assert.equal(plan.remoteMode, "read-write");
  assert.equal(plan.apiUrl, "http://127.0.0.1:9084");
  assert.equal(plan.namespace, "repo-sample");
});

test("resolveTurboCache validates systemd credentials when CI_TURBO_CREDENTIAL_PROVIDER=systemd", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-turbo-systemd-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credDir = await mkdtemp(path.join(os.tmpdir(), "fleet-turbo-creds-"));
  t.after(() => rm(credDir, { recursive: true, force: true }));

  await writeFile(
    path.join(dir, ".fleet.json"),
    JSON.stringify({ schemaVersion: 3, turboTeam: "repo-sample" }),
  );
  await writeFile(path.join(credDir, "turbo-cache"), "secret-credential");

  const plan = await resolveTurboCache({
    workspace: dir,
    env: {
      CI_TURBO_CREDENTIAL_PROVIDER: "systemd",
      CREDENTIALS_DIRECTORY: credDir,
      FLEET_TURBO_API: "http://127.0.0.1:9090",
    },
  });
  assert.equal(plan.remoteMode, "read-write");
  assert.equal(plan.apiUrl, "http://127.0.0.1:9090");
  assert.equal(plan.namespace, "repo-sample");
});
