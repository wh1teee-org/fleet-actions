// Fleet vNext dynamic zero-hardcode runtime & supply-chain contract verifier.
// Zero external dependencies, zero hardcoded versions, zero package exclusion allowlists.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const SEMVER_RE = /^\d+\.\d+\.\d+$/u;
const PRE_SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/u;
const LEGACY_PM_RE = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha512\.[0-9a-f]{128})?$/u;

function readText(root, rel, errors, required = true) {
  const full = path.join(root, rel);
  if (!existsSync(full)) {
    if (required) errors.push(`${rel}: missing required file`);
    return null;
  }
  return readFileSync(full, "utf8");
}

function readJson(root, rel, errors, required = true) {
  const text = readText(root, rel, errors, required);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    errors.push(`${rel}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

export function parseCatalogVersion(yaml, pkg, preferredCatalog = null) {
  if (!yaml) return null;
  const lines = yaml.split(/\r?\n/u);
  let inCatalogs = false;
  let inTopCatalog = false;
  let currentCatalog = "";
  let fallbackMatch = null;

  for (const line of lines) {
    if (/^catalogs:\s*$/u.test(line)) {
      inCatalogs = true;
      inTopCatalog = false;
      currentCatalog = "";
      continue;
    }
    if (/^catalog:\s*$/u.test(line)) {
      inTopCatalog = true;
      inCatalogs = false;
      currentCatalog = "";
      continue;
    }
    if (/^[A-Za-z0-9_-]+:/u.test(line)) {
      inCatalogs = false;
      inTopCatalog = false;
      currentCatalog = "";
      continue;
    }
    if (inCatalogs) {
      const sec = /^  ['"]?([A-Za-z0-9_/-]+)['"]?:\s*$/u.exec(line);
      if (sec) {
        currentCatalog = sec[1];
        continue;
      }
      const entry = /^    ['"]?([^'":\s]+)['"]?:\s*['"]?([^'"\s#]+)['"]?/u.exec(line);
      if (entry && entry[1] === pkg) {
        const raw = entry[2];
        const ver = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
        if (PRE_SEMVER_RE.test(ver)) {
          if (preferredCatalog === null || currentCatalog === preferredCatalog) return ver;
          if (fallbackMatch === null) fallbackMatch = ver;
        }
      }
    } else if (inTopCatalog) {
      const entry = /^  ['"]?([^'":\s]+)['"]?:\s*['"]?([^'"\s#]+)['"]?/u.exec(line);
      if (entry && entry[1] === pkg) {
        const raw = entry[2];
        const ver = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
        if (PRE_SEMVER_RE.test(ver)) {
          if (preferredCatalog === null) return ver;
          if (fallbackMatch === null) fallbackMatch = ver;
        }
      }
    }
  }
  return fallbackMatch;
}

function discoverDockerfiles(root, configured) {
  if (Array.isArray(configured)) {
    return configured.filter((entry) => typeof entry === "string" && entry.length > 0);
  }
  const found = [];
  if (existsSync(path.join(root, "Dockerfile"))) found.push("Dockerfile");
  for (const parent of ["apps", "services", "ops/docker"]) {
    const dir = path.join(root, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `${parent}/${entry.name}/Dockerfile`;
      if (existsSync(path.join(root, rel))) found.push(rel);
    }
  }
  return found.sort();
}

export function verifyRuntimeContract(root = process.cwd(), options = {}) {
  const resolvedRoot = path.resolve(root);
  const errors = [];
  const checks = [];

  const nodeVersion = readText(resolvedRoot, ".node-version", errors, true)?.trim() ?? "";
  const nvmrc = readText(resolvedRoot, ".nvmrc", errors, false)?.trim() ?? null;
  const rootPkg = readJson(resolvedRoot, "package.json", errors, true) ?? {};
  const fleetConfig = readJson(resolvedRoot, ".fleet.json", errors, false);
  const workspaceYaml = readText(resolvedRoot, "pnpm-workspace.yaml", errors, false);
  const bunVersionFile = readText(resolvedRoot, ".bun-version", errors, false)?.trim() ?? "";
  const verifyConfig = fleetConfig?.verify ?? {};

  if (!SEMVER_RE.test(nodeVersion)) {
    errors.push(`.node-version must be exact semver (got "${nodeVersion}")`);
  }

  // Resolve pnpm version from devEngines.packageManager (preferred) or legacy packageManager.
  let pnpmVersion = "";
  const devPm = rootPkg.devEngines?.packageManager;
  if (devPm !== undefined) {
    if (devPm?.name !== "pnpm" || (devPm.onFail !== undefined && devPm.onFail !== "error")) {
      errors.push('package.json devEngines.packageManager must pin pnpm with onFail="error"');
    }
    pnpmVersion = String(devPm?.version ?? "").trim();
    if (!SEMVER_RE.test(pnpmVersion)) {
      errors.push(`package.json devEngines.packageManager.version must be exact semver (got "${pnpmVersion}")`);
    }
    if (Object.hasOwn(rootPkg, "packageManager")) {
      errors.push("package.json must not define legacy packageManager alongside devEngines.packageManager");
    }
  } else if (typeof rootPkg.packageManager === "string") {
    const match = LEGACY_PM_RE.exec(rootPkg.packageManager.trim());
    if (!match) {
      errors.push(`package.json packageManager must pin pnpm@<semver> (got "${rootPkg.packageManager}")`);
    } else {
      pnpmVersion = match[1];
    }
  } else {
    errors.push("package.json must declare devEngines.packageManager (or packageManager) for pnpm");
  }

  // 1. Manifests and workspace engines alignment
  checks.push("manifests");
  if (nvmrc !== null && nvmrc !== nodeVersion) {
    errors.push(`.nvmrc (${nvmrc}) must match .node-version (${nodeVersion})`);
  }
  if (rootPkg.engines?.node !== nodeVersion) {
    errors.push(`package.json engines.node (${rootPkg.engines?.node}) must equal .node-version (${nodeVersion})`);
  }
  if (pnpmVersion && rootPkg.engines?.pnpm !== undefined && rootPkg.engines.pnpm !== pnpmVersion) {
    errors.push(`package.json engines.pnpm (${rootPkg.engines.pnpm}) must equal ${pnpmVersion}`);
  }
  if (rootPkg.devEngines?.runtime !== undefined) {
    if (rootPkg.devEngines.runtime.name !== "node" || rootPkg.devEngines.runtime.version !== nodeVersion) {
      errors.push(`package.json devEngines.runtime must pin node@${nodeVersion}`);
    }
  }

  const requireWorkspaceEnginesNode = verifyConfig.requireWorkspaceEnginesNode === true;
  for (const parent of ["apps", "packages", "services"]) {
    const dir = path.join(resolvedRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `${parent}/${entry.name}/package.json`;
      if (!existsSync(path.join(resolvedRoot, rel))) continue;
      const pkg = readJson(resolvedRoot, rel, errors, false);
      if (!pkg) continue;
      if (pkg.engines?.node !== undefined && pkg.engines.node !== nodeVersion) {
        errors.push(`${rel} engines.node (${pkg.engines.node}) must equal ${nodeVersion}`);
      } else if (requireWorkspaceEnginesNode && pkg.engines?.node !== nodeVersion) {
        errors.push(`${rel} engines.node must equal ${nodeVersion}`);
      }
    }
  }

  // 2. Thin .fleet.json contract (when present)
  let bunVersion = bunVersionFile;
  if (fleetConfig !== null) {
    checks.push("fleet-config");
    if (fleetConfig.schemaVersion !== 3) {
      errors.push(`.fleet.json schemaVersion must be 3 (got ${fleetConfig.schemaVersion})`);
    }
    if (fleetConfig.repository !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(fleetConfig.repository)) {
      errors.push(`.fleet.json repository must be owner/repo (got "${fleetConfig.repository}")`);
    }
    const overrides = fleetConfig.overrides ?? {};
    if (overrides.node !== undefined && overrides.node !== nodeVersion) {
      errors.push(`.fleet.json overrides.node (${overrides.node}) must match .node-version (${nodeVersion})`);
    }
    if (overrides.pnpm !== undefined && pnpmVersion && overrides.pnpm !== pnpmVersion) {
      errors.push(`.fleet.json overrides.pnpm (${overrides.pnpm}) must match package.json pnpm (${pnpmVersion})`);
    }
    if (overrides.bun !== undefined) {
      if (!PRE_SEMVER_RE.test(String(overrides.bun))) {
        errors.push(`.fleet.json overrides.bun must be exact semver (got "${overrides.bun}")`);
      } else {
        if (bunVersion && bunVersion !== overrides.bun) {
          errors.push(`.bun-version (${bunVersion}) must match .fleet.json overrides.bun (${overrides.bun})`);
        }
        bunVersion = overrides.bun;
      }
    }
    if (!options.allowLegacyLock && existsSync(path.join(resolvedRoot, ".fleet/lock.json"))) {
      errors.push("legacy .fleet/lock.json must be removed once .fleet.json (schemaVersion 3) is active");
    }
  }
  if (!bunVersion && typeof rootPkg.engines?.bun === "string" && PRE_SEMVER_RE.test(rootPkg.engines.bun.trim())) {
    bunVersion = rootPkg.engines.bun.trim();
  }
  if (bunVersion && typeof rootPkg.engines?.bun === "string" && PRE_SEMVER_RE.test(rootPkg.engines.bun.trim())) {
    if (rootPkg.engines.bun.trim() !== bunVersion) {
      errors.push(`package.json engines.bun (${rootPkg.engines.bun}) must match Bun version (${bunVersion})`);
    }
  }

  // 3. pnpm-workspace.yaml core supply-chain invariants (zero exclusion allowlists)
  if (workspaceYaml !== null) {
    checks.push("pnpm-workspace");
    const requireGvs = verifyConfig.requireGvs !== false;
    const minAgeMatch = /^minimumReleaseAge:\s*(\d+)\s*$/mu.exec(workspaceYaml);
    if (!minAgeMatch || Number(minAgeMatch[1]) < 1440) {
      errors.push("pnpm-workspace.yaml must set minimumReleaseAge >= 1440");
    }
    const requiredRules = [
      ["trustPolicy: no-downgrade", /^trustPolicy:\s*no-downgrade\s*$/mu],
      ["strictDepBuilds: true", /^strictDepBuilds:\s*true\s*$/mu],
      ["trustLockfile: false", /^trustLockfile:\s*false\s*$/mu],
    ];
    if (requireGvs) {
      requiredRules.push(["enableGlobalVirtualStore: true", /^enableGlobalVirtualStore:\s*true\s*$/mu]);
    }
    for (const [label, regex] of requiredRules) {
      if (!regex.test(workspaceYaml)) {
        errors.push(`pnpm-workspace.yaml must set ${label}`);
      }
    }
    const wsNodeMatch = /^nodeVersion:\s*['"]?([^'"\s#]+)['"]?\s*$/mu.exec(workspaceYaml);
    if (wsNodeMatch && nodeVersion && wsNodeMatch[1] !== nodeVersion) {
      errors.push(`pnpm-workspace.yaml nodeVersion (${wsNodeMatch[1]}) must match .node-version (${nodeVersion})`);
    }
    if (/^trustLockfile:\s*true\s*$/mu.test(workspaceYaml) || /^dangerouslyAllowAllBuilds:\s*true\s*$/mu.test(workspaceYaml)) {
      errors.push("pnpm-workspace.yaml must not enable trustLockfile or dangerouslyAllowAllBuilds");
    }
  }

  // 4. Dynamic Dockerfile alignment
  const dockerfiles = discoverDockerfiles(resolvedRoot, verifyConfig.dockerfiles);
  if (dockerfiles.length > 0) {
    checks.push("dockerfiles");
    for (const rel of dockerfiles) {
      const df = readText(resolvedRoot, rel, errors, Array.isArray(verifyConfig.dockerfiles));
      if (df === null) continue;
      for (const line of df.split(/\r?\n/u)) {
        if (/^\s*FROM\s+/iu.test(line) && (/:latest\b/iu.test(line) || /\bnode:(?:18|20|22)\b/u.test(line))) {
          errors.push(`${rel} forbids floating :latest or legacy unpinned node base tag: ${line.trim()}`);
        }
        const nodeArg = /^\s*ARG\s+(?:FLEET_)?NODE_VERSION=([^\s#]+)/u.exec(line);
        if (nodeArg && nodeVersion && nodeArg[1] !== nodeVersion) {
          errors.push(`${rel} pins ${nodeArg[0].trim()}, expected ${nodeVersion}`);
        }
        const pnpmArg = /^\s*ARG\s+(?:FLEET_)?PNPM_VERSION=([^\s#]+)/u.exec(line);
        if (pnpmArg && pnpmVersion && pnpmArg[1] !== pnpmVersion) {
          errors.push(`${rel} pins ${pnpmArg[0].trim()}, expected ${pnpmVersion}`);
        }
        const bunArg = /^\s*ARG\s+(?:FLEET_)?BUN_VERSION=([^\s#]+)/u.exec(line);
        if (bunArg && bunVersion && bunArg[1] !== bunVersion) {
          errors.push(`${rel} pins ${bunArg[0].trim()}, expected ${bunVersion}`);
        }
      }
      const bunRunnerMatch = /^\s*FROM\s+oven\/bun:[^\n]*\s+AS\s+runner\b/imu.exec(df);
      if (bunRunnerMatch) {
        const runnerStage = df.slice(bunRunnerMatch.index);
        if (/\bNODE_OPTIONS\b/u.test(runnerStage)) {
          errors.push(`${rel} Bun runner stage must not set NODE_OPTIONS`);
        }
      }
    }
  }

  // 5. Dynamic TypeScript dual-package separation (when declared in pnpm-workspace.yaml catalogs)
  const tsrsVersion = parseCatalogVersion(workspaceYaml, "tsrs", "typescript-cli");
  const tsApiVersion = parseCatalogVersion(workspaceYaml, "typescript", "typescript-api");
  const requireDual = verifyConfig.typescriptDual === true;
  if (requireDual) {
    if (!tsrsVersion) errors.push("pnpm-workspace.yaml must declare tsrs in catalog/catalogs");
    if (!tsApiVersion) errors.push("pnpm-workspace.yaml must declare typescript in catalog/catalogs");
  }
  if (fleetConfig?.overrides?.tsrs && tsrsVersion && fleetConfig.overrides.tsrs !== tsrsVersion) {
    errors.push(`.fleet.json overrides.tsrs (${fleetConfig.overrides.tsrs}) must match catalog tsrs (${tsrsVersion})`);
  }
  if (tsrsVersion && tsApiVersion) {
    checks.push("typescript-dual");
    const checkInstalled = options.requireInstalled ?? existsSync(path.join(resolvedRoot, "node_modules"));
    if (checkInstalled) {
      try {
        const req = createRequire(path.join(resolvedRoot, "package.json"));
        const tsrsPkgPath = req.resolve("tsrs/package.json");
        const tsPkgPath = req.resolve("typescript/package.json");
        if (realpathSync(tsrsPkgPath) === realpathSync(tsPkgPath)) {
          errors.push("tsrs and typescript must resolve to distinct packages");
        }
        const tsrsPkg = JSON.parse(readFileSync(tsrsPkgPath, "utf8"));
        const tsPkg = JSON.parse(readFileSync(tsPkgPath, "utf8"));
        if (tsrsPkg.version !== tsrsVersion) {
          errors.push(`installed tsrs ${tsrsPkg.version} !== catalog ${tsrsVersion}`);
        }
        if (tsPkg.version !== tsApiVersion) {
          errors.push(`installed typescript ${tsPkg.version} !== catalog ${tsApiVersion}`);
        }
        if (typeof req("typescript").createProgram !== "function") {
          errors.push("typescript API package must expose createProgram");
        }
        const relBin = typeof tsrsPkg.bin === "string" ? tsrsPkg.bin : tsrsPkg.bin?.tsrs;
        if (!relBin) {
          errors.push("tsrs package must expose a tsrs binary");
        } else {
          const cliOutput = execFileSync(
            process.execPath,
            [path.resolve(path.dirname(tsrsPkgPath), relBin), "--version"],
            { encoding: "utf8" },
          ).trim();
          if (!cliOutput.includes(tsrsVersion)) {
            errors.push(`tsrs --version output (${cliOutput}) does not match ${tsrsVersion}`);
          }
        }
      } catch (error) {
        errors.push(`TypeScript dual-package check failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    root: resolvedRoot,
    nodeVersion,
    pnpmVersion,
    bunVersion: bunVersion || null,
    tsrsVersion: tsrsVersion || null,
    typescriptApiVersion: tsApiVersion || null,
    checks,
    errors,
  };
}
