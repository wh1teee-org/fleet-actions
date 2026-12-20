#!/usr/bin/env node
// Fleet vNext native-manifest toolchain resolver.
// Reads .node-version, package.json, optional .fleet.json, and runner env vars.
import { execFileSync } from "node:child_process";
import { appendFile, lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_COREPACK_VERSION = "0.36.0";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/u;
const LEGACY_PM_RE = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha512\.[0-9a-f]{128})?$/u;
const EPHEMERAL_PROFILES = new Set(["ephemeral-hosted", "external-untrusted"]);

function requireString(value, label) {
  if (typeof value !== "string" || value.trim() === "" || /[\r\n\0]/u.test(value)) {
    throw new Error(`${label} must be a non-empty single-line string`);
  }
  return value.trim();
}

function optionalString(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "" || /[\r\n\0]/u.test(trimmed)) return "";
  return trimmed;
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function readOptionalJson(filePath) {
  try {
    return await readJson(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function command(executable, args) {
  return execFileSync(executable, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasSharedRunnerEnv(env) {
  return Boolean(
    optionalString(env.FLEET_PNPM_STORE_DIR) ||
    optionalString(env.CI_PNPM_STORE_DIR) ||
    optionalString(env.FLEET_PNPM_PHYSICAL_STORE_DIR) ||
    optionalString(env.CI_PNPM_PHYSICAL_STORE_DIR) ||
    optionalString(env.FLEET_CI_CACHE_GID),
  );
}

function expandPath(value, env) {
  return requireString(value, "cache path").replace(
    /\$\{(HOME|RUNNER_TEMP)\}/gu,
    (_match, name) => requireString(env[name], name),
  );
}

async function isRealDirectory(candidate) {
  if (!candidate) return false;
  try {
    const info = await lstat(candidate);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

async function resolveSharedCorepackHome(env, resolvedStore, resolvedPhysical) {
  const configured =
    optionalString(env.FLEET_COREPACK_HOME) ||
    optionalString(env.CI_COREPACK_HOME) ||
    optionalString(env.COREPACK_HOME);
  if (configured) return path.resolve(configured);

  // Runners that inject PNPM_CONFIG_STORE_DIR / CACHE_PHYSICAL_ROOT without
  // FLEET_COREPACK_HOME provide a shared sibling `corepack` directory beside `store`.
  const candidates = [];
  const physicalParent = path.dirname(resolvedPhysical);
  candidates.push(path.join(physicalParent, "corepack"));
  if (path.basename(physicalParent) === "store-views") {
    candidates.push(path.join(path.dirname(physicalParent), "corepack"));
  }
  const storeParent = path.dirname(resolvedStore);
  if (path.basename(storeParent) === "store-views") {
    candidates.push(path.join(path.dirname(storeParent), "corepack"));
  } else {
    candidates.push(path.join(storeParent, "corepack"));
  }
  const cacheRoot = optionalString(env.FLEET_CACHE_ROOT) || optionalString(env.CACHE_PHYSICAL_ROOT);
  if (cacheRoot) {
    candidates.push(path.join(path.resolve(cacheRoot), "pnpm", "corepack"));
  }

  for (const candidate of new Set(candidates)) {
    if (await isRealDirectory(candidate)) {
      return candidate;
    }
  }
  return expandPath("${RUNNER_TEMP}/corepack", env);
}

export function extractPnpmVersion(packageManifest) {
  const devPm = packageManifest.devEngines?.packageManager;
  const legacyPm = packageManifest.packageManager;

  if (devPm !== undefined) {
    if (devPm?.name !== "pnpm") {
      throw new Error("package.json devEngines.packageManager.name must be pnpm");
    }
    if (devPm.onFail !== undefined && devPm.onFail !== "error") {
      throw new Error("package.json devEngines.packageManager.onFail must be error");
    }
    const version = requireString(devPm.version, "package.json devEngines.packageManager.version");
    if (!SEMVER_RE.test(version)) {
      throw new Error(`package.json devEngines.packageManager.version must be exact semver: ${version}`);
    }
    if (legacyPm !== undefined) {
      const match = typeof legacyPm === "string" ? LEGACY_PM_RE.exec(legacyPm.trim()) : null;
      if (!match || match[1] !== version) {
        throw new Error(
          `package.json packageManager (${legacyPm}) conflicts with devEngines.packageManager (${version})`,
        );
      }
    }
    return version;
  }

  if (typeof legacyPm === "string") {
    const match = LEGACY_PM_RE.exec(legacyPm.trim());
    if (!match) {
      throw new Error(`package.json packageManager must pin pnpm@<semver>: ${legacyPm}`);
    }
    return match[1];
  }

  throw new Error("package.json must declare devEngines.packageManager (or packageManager) for pnpm");
}

export async function resolveCachePlan(requestedProfile, env = process.env) {
  const profiles = await readJson(path.join(import.meta.dirname, "cache-profiles.json"));
  const sharedEnvAvailable = hasSharedRunnerEnv(env);
  const isSelfHosted = env.RUNNER_ENVIRONMENT === "self-hosted";

  let effectiveProfile = requestedProfile;
  if (!effectiveProfile) {
    effectiveProfile = isSelfHosted && sharedEnvAvailable ? "self-hosted-shared" : "ephemeral-hosted";
  }

  if (EPHEMERAL_PROFILES.has(effectiveProfile) || effectiveProfile === "macos-local") {
    const profile = profiles[effectiveProfile];
    const storeDir = expandPath(profile.store, env);
    const corepackHome = expandPath(profile.corepack, env);
    return {
      cacheProfile: effectiveProfile,
      effectiveMode: effectiveProfile,
      enableGlobalVirtualStore: profile.gvs,
      storeDir,
      physicalStoreDir: storeDir,
      corepackHome,
      shared: profile.sharedWrites,
    };
  }

  const configuredStore =
    optionalString(env.FLEET_PNPM_STORE_DIR) ||
    optionalString(env.CI_PNPM_STORE_DIR) ||
    optionalString(env.PNPM_CONFIG_STORE_DIR);
  const configuredPhysical =
    optionalString(env.FLEET_PNPM_PHYSICAL_STORE_DIR) ||
    optionalString(env.CI_PNPM_PHYSICAL_STORE_DIR) ||
    configuredStore;

  // Degrade cleanly to ephemeral-hosted whenever no shared store env var is injected
  // (e.g., GitHub-hosted runners OR Docker container jobs running on self-hosted runners).
  if (!configuredStore) {
    const ephemeral = profiles["ephemeral-hosted"];
    const storeDir = expandPath(ephemeral.store, env);
    const corepackHome = expandPath(ephemeral.corepack, env);
    return {
      cacheProfile: "ephemeral-hosted",
      effectiveMode: "ephemeral-hosted",
      enableGlobalVirtualStore: ephemeral.gvs,
      storeDir,
      physicalStoreDir: storeDir,
      corepackHome,
      shared: ephemeral.sharedWrites,
    };
  }
  const resolvedStore = path.resolve(configuredStore);
  const resolvedPhysical = path.resolve(configuredPhysical);
  const corepackHome = await resolveSharedCorepackHome(env, resolvedStore, resolvedPhysical);
  const gvsDisabled = env.FLEET_DISABLE_GVS === "1" || env.PNPM_CONFIG_ENABLE_GLOBAL_VIRTUAL_STORE === "false";
  return {
    cacheProfile: effectiveProfile,
    effectiveMode: "self-hosted-shared",
    enableGlobalVirtualStore: !gvsDisabled,
    storeDir: resolvedStore,
    physicalStoreDir: resolvedPhysical,
    corepackHome,
    shared: true,
  };
}

export async function resolveToolchain({
  workspace,
  env = process.env,
} = {}) {
  const resolvedWorkspace = path.resolve(
    workspace ?? env.FLEET_WORKSPACE ?? env.GITHUB_WORKSPACE ?? process.cwd(),
  );
  const [packageManifest, nodeVersionFile, fleetConfig] = await Promise.all([
    readJson(path.join(resolvedWorkspace, "package.json")),
    readFile(path.join(resolvedWorkspace, ".node-version"), "utf8"),
    readOptionalJson(path.join(resolvedWorkspace, ".fleet.json")),
  ]);

  const nodeVersion = requireString(nodeVersionFile.trim(), ".node-version");
  if (!SEMVER_RE.test(nodeVersion)) {
    throw new Error(`.node-version must be exact semver: ${nodeVersion}`);
  }
  if (packageManifest.engines?.node !== undefined && packageManifest.engines.node !== nodeVersion) {
    throw new Error(
      `package.json engines.node mismatch: expected ${nodeVersion}, got ${packageManifest.engines.node}`,
    );
  }
  const devRuntime = packageManifest.devEngines?.runtime;
  if (devRuntime !== undefined) {
    if (devRuntime.name !== "node" || devRuntime.version !== nodeVersion) {
      throw new Error(
        `package.json devEngines.runtime mismatch: expected node@${nodeVersion}, got ${devRuntime.name}@${devRuntime.version}`,
      );
    }
  }

  const pnpmVersion = extractPnpmVersion(packageManifest);
  if (packageManifest.engines?.pnpm !== undefined && packageManifest.engines.pnpm !== pnpmVersion) {
    throw new Error(
      `package.json engines.pnpm mismatch: expected ${pnpmVersion}, got ${packageManifest.engines.pnpm}`,
    );
  }

  const packageManager = `pnpm@${pnpmVersion}`;
  const corepackVersion = requireString(
    optionalString(env.FLEET_COREPACK_VERSION_OVERRIDE) ||
      optionalString(fleetConfig.overrides?.corepack) ||
      DEFAULT_COREPACK_VERSION,
    "Corepack version",
  );

  const overrideProfile = optionalString(env.FLEET_CACHE_PROFILE_OVERRIDE);
  const configuredProfile = optionalString(fleetConfig.cacheProfile);
  const requestedProfile = overrideProfile || configuredProfile;
  const cache = await resolveCachePlan(requestedProfile, env);

  return {
    workspace: resolvedWorkspace,
    nodeVersion,
    corepackVersion,
    pnpmVersion,
    packageManager,
    ...cache,
  };
}

async function emitGithubOutput(filePath, plan) {
  const outputs = {
    "node-version": plan.nodeVersion,
    "corepack-version": plan.corepackVersion,
    "pnpm-version": plan.pnpmVersion,
    "package-manager": plan.packageManager,
    "cache-profile": plan.cacheProfile,
    "store-dir": plan.storeDir,
  };
  await appendFile(
    filePath,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${requireString(value, key)}\n`)
      .join(""),
  );
}

function assertNode(plan) {
  if (process.versions.node !== plan.nodeVersion) {
    throw new Error(`Node.js mismatch: expected ${plan.nodeVersion}, got ${process.versions.node}`);
  }
  return { node: process.versions.node, verified: true };
}

function assertRuntime(plan) {
  assertNode(plan);
  const actualCorepack = command("corepack", ["--version"]);
  if (actualCorepack !== plan.corepackVersion) {
    throw new Error(`Corepack mismatch: expected ${plan.corepackVersion}, got ${actualCorepack}`);
  }
  return { node: process.versions.node, corepack: actualCorepack, verified: true };
}

function assertPnpm(plan) {
  const actualPnpm = command("pnpm", ["--version"]);
  if (actualPnpm !== plan.pnpmVersion) {
    throw new Error(`pnpm mismatch: expected ${plan.pnpmVersion}, got ${actualPnpm}`);
  }
  const configuredGvs = command("pnpm", ["config", "get", "enable-global-virtual-store"]);
  if (!new Set(["", "true", "false"]).has(configuredGvs)) {
    throw new Error(`invalid global virtual store value: ${configuredGvs}`);
  }
  const actualGvs = configuredGvs === "true";
  if (actualGvs !== plan.enableGlobalVirtualStore) {
    throw new Error(
      `global virtual store mismatch: expected ${plan.enableGlobalVirtualStore}, got ${configuredGvs || "effective false"}`,
    );
  }
  const actualStore = command("pnpm", ["store", "path"]);
  const expectedStore = path.resolve(process.env.FLEET_EXPECTED_STORE_DIR || plan.storeDir);
  if (actualStore !== expectedStore && !actualStore.startsWith(`${expectedStore}${path.sep}`)) {
    throw new Error(`pnpm store mismatch: expected ${expectedStore}, got ${actualStore}`);
  }
  return { pnpm: actualPnpm, store: actualStore, gvs: actualGvs, verified: true };
}

async function main() {
  const plan = await resolveToolchain();
  process.chdir(plan.workspace);
  const [mode, value, extra, fourth] = process.argv.slice(2);
  if (fourth !== undefined) throw new Error("too many arguments");
  if (mode === "--bootstrap-plan") {
    if (value !== undefined) throw new Error("--bootstrap-plan accepts no value");
    process.stdout.write(
      [
        plan.corepackHome,
        plan.storeDir,
        plan.physicalStoreDir,
        plan.enableGlobalVirtualStore,
        plan.shared,
        plan.effectiveMode,
      ].join("\t") + "\n",
    );
    return;
  }
  if (mode === "--github-output") {
    if (extra !== undefined && extra !== "--assert-node") throw new Error("too many arguments");
    await emitGithubOutput(requireString(value, "GITHUB_OUTPUT path"), plan);
    if (extra === "--assert-node") {
      return { emitted: true, ...assertNode(plan) };
    }
    return { emitted: true };
  }
  if (mode === "--assert-node") {
    if (value !== undefined) throw new Error("--assert-node accepts no value");
    return assertNode(plan);
  }
  if (mode === "--assert-runtime") {
    if (extra !== undefined) throw new Error("too many arguments");
    if (value !== undefined && value !== "--assert-pnpm") {
      throw new Error("--assert-runtime accepts no value");
    }
    const runtime = assertRuntime(plan);
    if (value === "--assert-pnpm") {
      return { ...runtime, ...assertPnpm(plan) };
    }
    return runtime;
  }
  if (mode === "--assert-pnpm") {
    if (value !== undefined) throw new Error("--assert-pnpm accepts no value");
    return assertPnpm(plan);
  }
  if (mode !== undefined && mode !== "--json") throw new Error(`unknown mode: ${mode}`);
  if (value !== undefined) throw new Error("--json accepts no value");
  return plan;
}

if (import.meta.main || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    const result = await main();
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
