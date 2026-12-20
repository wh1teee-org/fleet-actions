// Fleet vNext shared Vitest worker profiles.
import fs from "node:fs";
import os from "node:os";

const CACHED_HOST_WORKERS_KEY = Symbol.for("fleet.vitest.unitWorkers.v1");
const GIB = 1024 * 1024 * 1024;
const VITEST_UNIT_MINIMUM_WORKERS = 4;
const VITEST_UNIT_HOST_CORES_PER_WORKER = 4;
const VITEST_UNIT_TEST_TIMEOUT_MS = 15000;

function readHostPressureSnapshot() {
  let availableMemoryBytes = os.freemem();
  let memoryPsiSomeAvg10 = 0;
  let memoryPsiFullAvg10 = 0;
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
    const availMatch = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(meminfo);
    if (availMatch) availableMemoryBytes = Number(availMatch[1]) * 1024;
  } catch {
    // Non-Linux hosts fall back to os.freemem().
  }
  try {
    const psi = fs.readFileSync("/proc/pressure/memory", "utf8");
    const someMatch = /^some\b.*\bavg10=([0-9.]+)/mu.exec(psi);
    const fullMatch = /^full\b.*\bavg10=([0-9.]+)/mu.exec(psi);
    if (someMatch) memoryPsiSomeAvg10 = Number(someMatch[1]);
    if (fullMatch) memoryPsiFullAvg10 = Number(fullMatch[1]);
  } catch {
    // Non-Linux or kernels without PSI default to zero stall pressure.
  }
  return { availableMemoryBytes, memoryPsiSomeAvg10, memoryPsiFullAvg10 };
}

function parseWorkerOverride(raw, cores) {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return Math.min(cores, parsed);
}

/**
 * Unit workers scale with the host: each Vitest process takes one core in 4,
 * with a floor of 4 on small hosts (bounded by available cores).
 *
 * When invoked with no arguments or explicit pressure options, workers back off
 * only under live memory pressure (MemAvailable / Linux memory PSI stalls) or
 * extreme CPU oversubscription (load/cores >= 2.5). Override with
 * FLEET_VITEST_MAX_WORKERS or disable with FLEET_VITEST_DISABLE_PRESSURE_THROTTLE=1.
 */
export function fleetUnitWorkers(cores = os.availableParallelism(), options) {
  if (!Number.isSafeInteger(cores) || cores < 1) {
    throw new Error("available core count must be a positive integer");
  }
  const base = Math.min(
    cores,
    Math.max(VITEST_UNIT_MINIMUM_WORKERS, Math.floor(cores / VITEST_UNIT_HOST_CORES_PER_WORKER)),
  );
  const useLiveHostPressure = arguments.length === 0;
  if (!useLiveHostPressure && options === undefined) return base;

  const env = options?.env ?? process.env;
  const override = parseWorkerOverride(env?.FLEET_VITEST_MAX_WORKERS, cores);
  if (override !== undefined) return override;
  if (env?.FLEET_VITEST_DISABLE_PRESSURE_THROTTLE === "1") return base;

  if (useLiveHostPressure && Number.isSafeInteger(globalThis[CACHED_HOST_WORKERS_KEY])) {
    return globalThis[CACHED_HOST_WORKERS_KEY];
  }

  let availableMemoryBytes = options?.availableMemoryBytes;
  let memoryPsiSomeAvg10 = options?.memoryPsiSomeAvg10;
  let memoryPsiFullAvg10 = options?.memoryPsiFullAvg10;
  if (
    availableMemoryBytes === undefined ||
    memoryPsiSomeAvg10 === undefined ||
    memoryPsiFullAvg10 === undefined
  ) {
    const snapshot = readHostPressureSnapshot();
    if (availableMemoryBytes === undefined) availableMemoryBytes = snapshot.availableMemoryBytes;
    if (memoryPsiSomeAvg10 === undefined) memoryPsiSomeAvg10 = snapshot.memoryPsiSomeAvg10;
    if (memoryPsiFullAvg10 === undefined) memoryPsiFullAvg10 = snapshot.memoryPsiFullAvg10;
  }
  const loadAvg1m = options?.loadAvg1m ?? (process.platform === "win32" ? 0 : os.loadavg()[0] ?? 0);
  const loadRatio = loadAvg1m / cores;

  let workers = base;
  if (availableMemoryBytes <= 3 * GIB || memoryPsiFullAvg10 >= 40) {
    workers = 1;
  } else if (availableMemoryBytes <= 8 * GIB || memoryPsiSomeAvg10 >= 25 || loadRatio >= 2.5) {
    workers = Math.min(base, Math.max(2, Math.floor(base / 2)));
  }

  if (useLiveHostPressure) {
    globalThis[CACHED_HOST_WORKERS_KEY] = workers;
  }
  return workers;
}

export const fleetVitestProfiles = Object.freeze({
  unit: Object.freeze({
    pool: "forks",
    maxWorkers: fleetUnitWorkers(),
    fileParallelism: true,
    fsModuleCache: true,
    testTimeout: VITEST_UNIT_TEST_TIMEOUT_MS,
  }),
  sharedState: Object.freeze({
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    fsModuleCache: true,
  }),
  browser: Object.freeze({
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
  }),
});

export function fleetVitestProfile(name) {
  const profile = fleetVitestProfiles[name];
  if (!profile) throw new Error(`unknown fleet Vitest profile: ${name}`);
  return profile;
}
