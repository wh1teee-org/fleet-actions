#!/usr/bin/env node
// Fleet vNext Turbo remote/local cache resolver.
// Reads .fleet.json + runner environment variables (no private infra hardcoded).
import { appendFile, lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

function requireText(value, label) {
  if (typeof value !== "string" || value.trim().length === 0 || /[\r\n\0]/u.test(value)) {
    throw new Error(`${label} must be a non-empty single-line string`);
  }
  return value.trim();
}

function optionalText(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length === 0 || /[\r\n\0]/u.test(trimmed)) return "";
  return trimmed;
}

async function readOptionalJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

export async function resolveTurboCache({
  workspace,
  env = process.env,
} = {}) {
  const root = path.resolve(workspace ?? env.FLEET_WORKSPACE ?? env.GITHUB_WORKSPACE ?? process.cwd());
  const fleet = await readOptionalJson(path.join(root, ".fleet.json"));
  const turbo = fleet.turbo ?? {};

  const namespace =
    optionalText(env.FLEET_TURBO_TEAM_OVERRIDE) ||
    optionalText(env.FLEET_TURBO_TEAM) ||
    optionalText(turbo.team) ||
    optionalText(fleet.turboTeam) ||
    optionalText(env.TURBO_TEAM);
  const cacheDirRel = optionalText(turbo.cacheDir) || ".turbo/cache";
  const remoteMode = optionalText(turbo.remoteMode) || "read-write";

  const localOnlyInput = optionalText(env.FLEET_TURBO_LOCAL_ONLY_INPUT);
  let localOnly;
  if (localOnlyInput === "true" || localOnlyInput === "1") {
    localOnly = true;
  } else if (localOnlyInput === "false" || localOnlyInput === "0") {
    localOnly = false;
  } else {
    localOnly =
      env.FLEET_TURBO_LOCAL_ONLY === "1" ||
      env.FLEET_TURBO_LOCAL_ONLY === "true" ||
      env.CI_SCALESET_TURBO_LOCAL_ONLY === "1" ||
      remoteMode === "disabled" ||
      remoteMode === "local-only";
  }

  const configuredApiUrl =
    optionalText(env.FLEET_TURBO_API_OVERRIDE) ||
    optionalText(env.FLEET_TURBO_API) ||
    optionalText(env.TURBO_API) ||
    optionalText(turbo.apiUrl) ||
    (Number.isSafeInteger(turbo.apiPort) && turbo.apiPort > 0
      ? `http://127.0.0.1:${turbo.apiPort}`
      : "");

  const plan = {
    namespace: localOnly ? namespace || null : requireText(namespace, "Turbo namespace (turbo.team / turboTeam)"),
    cacheDir: path.resolve(root, cacheDirRel),
    apiUrl: localOnly ? null : requireText(configuredApiUrl, "Turbo API URL (TURBO_API / turbo.apiUrl)"),
    remoteMode: localOnly ? "local-only" : "read-write",
    signatureRequired: true,
  };

  if (!localOnly) {
    if (env.CI_TURBO_CREDENTIAL_PROVIDER === "systemd") {
      const credentialDirectory = requireText(env.CREDENTIALS_DIRECTORY, "systemd credential directory");
      if (!path.isAbsolute(credentialDirectory)) {
        throw new Error("systemd credential directory must be absolute");
      }
      const credential = await lstat(path.join(credentialDirectory, "turbo-cache")).catch(() => null);
      if (credential === null || !credential.isFile() || credential.isSymbolicLink()) {
        throw new Error("systemd Turbo credential is unavailable");
      }
    } else {
      requireText(env.TURBO_TOKEN, "TURBO_TOKEN");
      requireText(env.TURBO_REMOTE_CACHE_SIGNATURE_KEY, "TURBO_REMOTE_CACHE_SIGNATURE_KEY");
    }
  }

  return plan;
}

async function main() {
  const plan = await resolveTurboCache();
  const mode = process.argv[2];
  if (mode === "--github-env") {
    const output = requireText(process.env.GITHUB_ENV, "GITHUB_ENV");
    const lines = [
      `TURBO_CACHE_DIR=${plan.cacheDir}`,
      `FLEET_TURBO_REMOTE_MODE=${plan.remoteMode}`,
    ];
    if (plan.remoteMode === "local-only") {
      lines.push("TURBO_CACHE=local:rw");
    } else {
      lines.push(`TURBO_API=${plan.apiUrl}`, `TURBO_TEAM=${plan.namespace}`);
    }
    await appendFile(output, `${lines.join("\n")}\n`);
  } else if (mode !== undefined && mode !== "--json") {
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
