import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  fleetKnipConfig,
  fleetReactDoctorConfig,
  fleetUnitWorkers,
  fleetVitestProfile,
  fleetVitestProfiles,
} from "../packages/fleet/src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GIB = 1024 * 1024 * 1024;

test("Vitest profiles scale cleanly and honor pressure throttle and env overrides", () => {
  assert.equal(fleetUnitWorkers(4), 4);
  assert.equal(fleetUnitWorkers(32), 8);
  assert.equal(
    fleetUnitWorkers(32, {
      availableMemoryBytes: 2 * GIB,
      memoryPsiSomeAvg10: 0,
      memoryPsiFullAvg10: 0,
      loadAvg1m: 1,
      env: {},
    }),
    1,
  );
  assert.equal(
    fleetUnitWorkers(32, {
      availableMemoryBytes: 6 * GIB,
      memoryPsiSomeAvg10: 0,
      memoryPsiFullAvg10: 0,
      loadAvg1m: 1,
      env: {},
    }),
    4,
  );
  assert.equal(
    fleetUnitWorkers(32, {
      availableMemoryBytes: 2 * GIB,
      env: { FLEET_VITEST_DISABLE_PRESSURE_THROTTLE: "1" },
    }),
    8,
  );
  assert.equal(
    fleetUnitWorkers(32, {
      env: { FLEET_VITEST_MAX_WORKERS: "3" },
    }),
    3,
  );
  assert.equal(fleetVitestProfile("unit"), fleetVitestProfiles.unit);
  assert.equal(fleetVitestProfile("sharedState").maxWorkers, 1);
  assert.equal(fleetVitestProfile("browser").fileParallelism, false);
  assert.throws(() => fleetVitestProfile("unknown"), /unknown fleet Vitest profile/);
});

test("Knip, React Doctor, Oxlint, and Oxfmt presets are valid and well-formed", async () => {
  assert.deepEqual(fleetKnipConfig, {});
  assert.equal(fleetReactDoctorConfig.blocking, "none");
  assert.equal(fleetReactDoctorConfig.supplyChain.enabled, false);

  const oxlintBase = JSON.parse(
    await readFile(path.join(ROOT, "packages/fleet/configs/oxlint/fleet-oxlint.json"), "utf8"),
  );
  const oxlintSource = JSON.parse(
    await readFile(path.join(ROOT, "packages/fleet/configs/oxlint/fleet-oxlint-source.json"), "utf8"),
  );
  const oxlintProduct = JSON.parse(
    await readFile(path.join(ROOT, "packages/fleet/configs/oxlint/fleet-oxlint-product.json"), "utf8"),
  );
  const oxfmt = JSON.parse(
    await readFile(path.join(ROOT, "packages/fleet/configs/oxfmt/fleet-oxfmt.json"), "utf8"),
  );

  assert.equal(oxlintBase.options.maxWarnings, 0);
  assert.deepEqual(oxlintSource.extends, ["./fleet-oxlint.json"]);
  assert.deepEqual(oxlintProduct.extends, ["./fleet-oxlint-source.json"]);
  assert.equal(oxfmt.printWidth, 80);
  assert.equal(oxfmt.sortPackageJson, false);
});
