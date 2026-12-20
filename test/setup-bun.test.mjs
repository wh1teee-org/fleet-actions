import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { resolveBun } from "../setup-bun/resolve-bun.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("resolveBun resolves from .bun-version, package.json engines.bun, and .fleet.json overrides.bun", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-bun-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(path.join(dir, "package.json"), JSON.stringify({ engines: { bun: "1.4.2" } }));
  assert.equal((await resolveBun({ workspace: dir, env: {} })).bunVersion, "1.4.2");

  await writeFile(path.join(dir, ".bun-version"), "1.5.0\n");
  assert.equal((await resolveBun({ workspace: dir, env: {} })).bunVersion, "1.5.0");

  await writeFile(
    path.join(dir, ".fleet.json"),
    JSON.stringify({ schemaVersion: 3, overrides: { bun: "1.5.0" } }),
  );
  assert.equal((await resolveBun({ workspace: dir, env: {} })).bunVersion, "1.5.0");

  // Explicit input override wins
  assert.equal(
    (await resolveBun({ workspace: dir, env: { FLEET_BUN_VERSION_OVERRIDE: "1.5.1" } })).bunVersion,
    "1.5.1",
  );

  // Drift between .bun-version and .fleet.json overrides.bun fails closed
  await writeFile(
    path.join(dir, ".fleet.json"),
    JSON.stringify({ schemaVersion: 3, overrides: { bun: "1.5.2" } }),
  );
  await assert.rejects(
    resolveBun({ workspace: dir, env: {} }),
    /does not match \.fleet\.json overrides\.bun/,
  );
});

test("install-bun.sh reuses matching preinstalled binary without network access", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fleet-bun-bin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeBun = path.join(dir, "bun");
  await writeFile(fakeBun, '#!/usr/bin/env bash\necho "1.5.0"\n');
  await chmod(fakeBun, 0o755);
  const githubPath = path.join(dir, "github.path");
  const githubEnv = path.join(dir, "github.env");
  const githubOutput = path.join(dir, "github.output");
  await writeFile(githubPath, "");
  await writeFile(githubEnv, "");
  await writeFile(githubOutput, "");

  const { stdout } = await execFileAsync(
    "bash",
    [path.join(ROOT, "setup-bun/install-bun.sh")],
    {
      env: {
        ...process.env,
        FLEET_BUN_VERSION: "1.5.0",
        FLEET_BUN_BIN: fakeBun,
        GITHUB_PATH: githubPath,
        GITHUB_ENV: githubEnv,
        GITHUB_OUTPUT: githubOutput,
      },
    },
  );
  assert.match(stdout, /reused bun 1\.5\.0/);
  assert.match(await readFile(githubEnv, "utf8"), new RegExp(`FLEET_BUN_BIN=${fakeBun}`));
  assert.match(await readFile(githubOutput, "utf8"), /cache-hit=true/);
});
