#!/usr/bin/env node
// Fleet vNext Bun version resolver.
// Priority: input override > .fleet.json overrides.bun > .bun-version > package.json engines.bun / devEngines.runtime.
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/u;

function optionalString(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "" || /[\r\n\0]/u.test(trimmed)) return "";
  return trimmed;
}

async function readOptionalText(filePath) {
  try {
    return (await readFile(filePath, "utf8")).trim();
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

async function readOptionalJson(filePath) {
  const text = await readOptionalText(filePath);
  return text ? JSON.parse(text) : {};
}

export async function resolveBun({
  workspace,
  env = process.env,
} = {}) {
  const resolvedWorkspace = path.resolve(
    workspace ?? env.FLEET_WORKSPACE ?? env.GITHUB_WORKSPACE ?? process.cwd(),
  );
  const [bunVersionFile, fleetConfig, packageManifest] = await Promise.all([
    readOptionalText(path.join(resolvedWorkspace, ".bun-version")),
    readOptionalJson(path.join(resolvedWorkspace, ".fleet.json")),
    readOptionalJson(path.join(resolvedWorkspace, "package.json")),
  ]);

  const inputVersion = optionalString(env.FLEET_BUN_VERSION_OVERRIDE);
  const fleetOverride = optionalString(fleetConfig.overrides?.bun);
  const fileVersion = optionalString(bunVersionFile);
  const devRuntimeVersion =
    packageManifest.devEngines?.runtime?.name === "bun"
      ? optionalString(packageManifest.devEngines.runtime.version)
      : "";
  const enginesVersion = optionalString(packageManifest.engines?.bun);

  const candidates = [
    ["input bun-version", inputVersion],
    [".fleet.json overrides.bun", fleetOverride],
    [".bun-version", fileVersion],
    ["package.json devEngines.runtime", devRuntimeVersion],
    ["package.json engines.bun", enginesVersion],
  ];

  let version = "";
  let source = "";
  for (const [label, candidate] of candidates) {
    if (!candidate) continue;
    if (label === "package.json engines.bun" && !SEMVER_RE.test(candidate)) {
      continue;
    }
    if (!SEMVER_RE.test(candidate)) {
      throw new Error(`${label} must be exact semver: ${candidate}`);
    }
    version = candidate;
    source = label;
    break;
  }

  if (!version) {
    throw new Error(
      "unable to resolve Bun version from bun-version input, .fleet.json overrides.bun, .bun-version, or package.json engines.bun",
    );
  }

  // Consistency check when both .bun-version and .fleet.json overrides.bun are set (unless explicitly overridden by input).
  if (!inputVersion && fileVersion && fleetOverride && fileVersion !== fleetOverride) {
    throw new Error(`.bun-version (${fileVersion}) does not match .fleet.json overrides.bun (${fleetOverride})`);
  }

  return {
    workspace: resolvedWorkspace,
    bunVersion: version,
    source,
    preferredBin: optionalString(env.FLEET_BUN_BIN_INPUT) || optionalString(env.FLEET_BUN_BIN),
  };
}

async function main() {
  const plan = await resolveBun();
  const [mode, value] = process.argv.slice(2);
  if (mode === "--github-output") {
    if (!value) throw new Error("GITHUB_OUTPUT path is required");
    await appendFile(
      value,
      `bun-version=${plan.bunVersion}\nbun-source=${plan.source}\n`,
    );
    return { emitted: true, ...plan };
  }
  if (mode !== undefined && mode !== "--json") {
    throw new Error(`unknown option: ${mode}`);
  }
  return plan;
}

if (import.meta.main || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
