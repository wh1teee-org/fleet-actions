#!/usr/bin/env node
// Fleet vNext frozen dependency installer with optional adapter and canonical store mutex.
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { withCanonicalLock } from "./pnpm-store-lock.mjs";

const PRUNE_POLICIES = new Set([
  "never",
  "before-install",
  "on-verify-failure",
  "before-and-on-failure",
]);
const REPAIR_POLICIES = new Set(["none", "reinstall-once"]);
const CAPTURE_LIMIT_BYTES = 1024 * 1024;
const COMMAND_BUFFER_BYTES = 64 * 1024 * 1024;

function fail(message) {
  throw new Error(message);
}

function requireBoolean(value, label) {
  if (typeof value !== "boolean") fail(`${label} must be a boolean`);
  return value;
}

function requireEnum(value, allowed, label) {
  if (typeof value !== "string" || !allowed.has(value)) {
    fail(`${label} is invalid`);
  }
  return value;
}

export function parseBooleanInput(value, label = "setup-turbo-cache") {
  if (value === "true") return true;
  if (value === "false") return false;
  fail(`${label} must be true or false`);
}

function canonicalRelativePath(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    /[\r\n\0]/u.test(value) ||
    path.isAbsolute(value) ||
    value.split(/[\\/]/u).includes("..")
  ) {
    fail(`${label} path is not canonical`);
  }
  return value;
}

export async function loadDependencyMaterialization(workspace, raw = {}) {
  const config = {
    adapter: raw.adapter ?? null,
    requireRtk: raw.requireRtk ?? false,
    prunePolicy: raw.prunePolicy ?? "never",
    repairPolicy: raw.repairPolicy ?? "none",
  };
  requireBoolean(config.requireRtk, "dependencyMaterialization.requireRtk");
  requireEnum(config.prunePolicy, PRUNE_POLICIES, "dependencyMaterialization.prunePolicy");
  requireEnum(config.repairPolicy, REPAIR_POLICIES, "dependencyMaterialization.repairPolicy");
  if (config.adapter === null) {
    if (config.prunePolicy !== "never" || config.repairPolicy !== "none" || config.requireRtk) {
      fail("dependencyMaterialization adapter is required by configured behavior");
    }
    return config;
  }

  const relative = canonicalRelativePath(config.adapter, "dependencyMaterialization adapter");
  const root = await realpath(workspace);
  const candidate = path.resolve(root, relative);
  const resolved = await realpath(candidate).catch(() => fail("dependencyMaterialization adapter is missing"));
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    fail("dependencyMaterialization adapter escapes workspace");
  }
  const info = await lstat(candidate);
  if (!info.isFile() || info.isSymbolicLink()) {
    fail("dependencyMaterialization adapter must be a regular non-symlink file");
  }
  return { ...config, adapter: resolved };
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0 || /[\r\n\0]/u.test(value)) {
    fail(`${name} is required`);
  }
  return value;
}

function forwardResult(result) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

function commandStatus(result) {
  return typeof result.status === "number" ? result.status : 1;
}

export function prepareDependencyEnvironment({ config, runAdapter }) {
  if (config.adapter === null) return;
  if (typeof runAdapter !== "function") fail("environment adapter runner is required");
  const result = runAdapter("prepare-environment");
  const status = typeof result === "number" ? result : commandStatus(result);
  if (status !== 0) {
    fail(`dependency environment adapter failed with status ${status}`);
  }
}

function normalizeLockedResult(result) {
  if (typeof result === "number") return { status: result, stdout: "", stderr: "" };
  if (result === null || typeof result !== "object") fail("locked command returned an invalid result");
  return {
    status: commandStatus(result),
    stdout: typeof result.stdout === "string" ? result.stdout.slice(-CAPTURE_LIMIT_BYTES) : "",
    stderr: typeof result.stderr === "string" ? result.stderr.slice(-CAPTURE_LIMIT_BYTES) : "",
  };
}

export function orchestrateDependencyInstall({
  workspace,
  config,
  cacheProfile = "",
  networkPolicy = "prefer-offline",
  runLocked,
  checkRtk = () => 0,
  verifyDependencySnapshot = false,
}) {
  requireEnum(networkPolicy, new Set(["offline-only", "prefer-offline"]), "network policy");
  if (typeof runLocked !== "function") fail("locked command runner is required");
  requireBoolean(verifyDependencySnapshot, "verifyDependencySnapshot");

  const runCommand = (command, envOverrides = {}) => normalizeLockedResult(runLocked(command, envOverrides));
  const runAdapter = (mode) => {
    if (config.adapter === null) return 0;
    return runCommand([process.execPath, config.adapter, mode, "--workspace", workspace]).status;
  };
  const requireSuccess = (status, label) => {
    if (status !== 0) fail(`${label} failed with status ${status}`);
  };

  let primaryError;
  try {
    if (config.adapter !== null) requireSuccess(runAdapter("prepare"), "dependency adapter prepare");
    if (config.requireRtk && cacheProfile !== "external-untrusted") {
      requireSuccess(checkRtk(), "dependency materialization requires rtk");
    }
    if (config.prunePolicy === "before-install" || config.prunePolicy === "before-and-on-failure") {
      requireSuccess(runAdapter("prune"), "dependency adapter prune");
    }

    const installArgs =
      networkPolicy === "offline-only"
        ? ["pnpm", "install", "--offline", "--frozen-lockfile"]
        : ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"];
    requireSuccess(runCommand(installArgs).status, "pnpm install");

    if (config.adapter !== null) {
      let verificationStatus = runAdapter("verify");
      if (verificationStatus !== 0 && config.repairPolicy === "reinstall-once") {
        if (config.prunePolicy === "on-verify-failure" || config.prunePolicy === "before-and-on-failure") {
          requireSuccess(runAdapter("prune"), "dependency adapter repair prune");
        }
        requireSuccess(runAdapter("prepare"), "dependency adapter repair prepare");
        requireSuccess(runCommand(installArgs).status, "pnpm repair install");
        verificationStatus = runAdapter("verify");
      }
      requireSuccess(verificationStatus, "dependency adapter verify");
    }
  } catch (error) {
    primaryError = error;
  }

  if (config.adapter !== null) {
    const reportStatus = runAdapter("report");
    if (!primaryError && reportStatus !== 0) {
      primaryError = new Error(`dependency adapter report failed with status ${reportStatus}`);
    }
  }
  if (primaryError) throw primaryError;
}

export function materializeDependenciesWithLock({
  workspace,
  config,
  cacheProfile,
  networkPolicy,
  lockPolicy,
  lockRoot,
  lockFile,
  flockBin,
  verifyDependencySnapshot,
  runCommand,
  checkRtk = () => 0,
  withLock = withCanonicalLock,
}) {
  if (typeof runCommand !== "function") fail("dependency command runner is required");
  if (typeof withLock !== "function") fail("canonical mutex runner is required");
  return withLock(
    {
      policy: lockPolicy,
      lockRoot,
      lockFile,
      flockBin,
    },
    () =>
      orchestrateDependencyInstall({
        workspace,
        config,
        cacheProfile,
        networkPolicy,
        runLocked: runCommand,
        checkRtk,
        verifyDependencySnapshot,
      }),
  );
}

async function loadDependencyConfig(workspace) {
  try {
    const raw = await readFile(path.join(workspace, ".fleet.json"), "utf8");
    const fleet = JSON.parse(raw);
    return loadDependencyMaterialization(workspace, fleet.dependencyMaterialization ?? {});
  } catch (error) {
    if (error?.code === "ENOENT") {
      return loadDependencyMaterialization(workspace, {});
    }
    throw error;
  }
}

async function prepareEnvironmentMain() {
  const workspace = await realpath(requiredEnvironment("FLEET_WORKSPACE"));
  const config = await loadDependencyConfig(workspace);
  prepareDependencyEnvironment({
    workspace,
    config,
    runAdapter(mode) {
      const result = spawnSync(process.execPath, [config.adapter, mode, "--workspace", workspace], {
        cwd: workspace,
        encoding: "utf8",
        env: process.env,
        maxBuffer: COMMAND_BUFFER_BYTES,
      });
      forwardResult(result);
      return result;
    },
  });
}

async function main() {
  if (process.argv[2] === "--prepare-environment") {
    await prepareEnvironmentMain();
    return;
  }
  if (process.argv[2] !== undefined) fail(`unknown install mode: ${process.argv[2]}`);
  const workspace = await realpath(requiredEnvironment("FLEET_WORKSPACE"));
  const cacheProfile = requiredEnvironment("FLEET_CACHE_PROFILE");
  const networkPolicy = requiredEnvironment("FLEET_NETWORK_POLICY");
  parseBooleanInput(process.env.FLEET_SETUP_TURBO_CACHE ?? "false");
  const lockPolicy = requiredEnvironment("FLEET_PNPM_LOCK_POLICY");
  const lockRoot = requiredEnvironment("FLEET_PNPM_LOCK_ROOT");
  const lockFile = requiredEnvironment("FLEET_PNPM_LOCK_FILE");
  const flockBin = process.env.FLEET_FLOCK_BIN ?? "/usr/bin/flock";
  const config = await loadDependencyConfig(workspace);
  const verifyDependencySnapshot = parseBooleanInput(
    requiredEnvironment("PNPM_CONFIG_ENABLE_GLOBAL_VIRTUAL_STORE"),
    "PNPM_CONFIG_ENABLE_GLOBAL_VIRTUAL_STORE",
  );

  const runCommand = (command, envOverrides = {}) => {
    const result = spawnSync(command[0], command.slice(1), {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, ...envOverrides },
      maxBuffer: COMMAND_BUFFER_BYTES,
    });
    forwardResult(result);
    return {
      status: commandStatus(result),
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
  const checkRtk = () => {
    const result = spawnSync("rtk", ["--version"], { cwd: workspace, stdio: "ignore" });
    return result.error ? 1 : commandStatus(result);
  };
  materializeDependenciesWithLock({
    workspace,
    config,
    cacheProfile,
    networkPolicy,
    lockPolicy,
    lockRoot,
    lockFile,
    flockBin,
    verifyDependencySnapshot,
    runCommand,
    checkRtk,
  });
}

if (import.meta.main || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
