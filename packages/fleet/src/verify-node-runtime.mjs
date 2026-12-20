// Fleet vNext Node.js runtime checker (zero hardcoded versions).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const SEMVER_RE = /^\d+\.\d+\.\d+$/u;
const LEGACY_PM_RE = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha512\.[0-9a-f]{128})?$/u;

export function readRequiredRuntime(root = process.cwd()) {
  const resolvedRoot = path.resolve(root);
  const pkgPath = path.join(resolvedRoot, "package.json");
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : {};
  const nodeVersionPath = path.join(resolvedRoot, ".node-version");

  const nodeVersion = existsSync(nodeVersionPath)
    ? readFileSync(nodeVersionPath, "utf8").trim()
    : String(pkg.engines?.node ?? "").trim();

  let pnpmVersion = String(pkg.devEngines?.packageManager?.version ?? "").trim();
  if (!pnpmVersion && typeof pkg.packageManager === "string") {
    const match = LEGACY_PM_RE.exec(pkg.packageManager.trim());
    if (match) pnpmVersion = match[1];
  }

  return {
    root: resolvedRoot,
    nodeVersion,
    pnpmVersion,
  };
}

export function verifyNodeRuntime(root = process.cwd(), actualNode = process.versions.node) {
  const { nodeVersion, pnpmVersion } = readRequiredRuntime(root);
  const errors = [];
  if (!SEMVER_RE.test(nodeVersion)) {
    errors.push(`expected exact semver Node.js version in .node-version or package.json engines.node, got "${nodeVersion}"`);
  } else if (actualNode !== nodeVersion) {
    errors.push(`Node.js runtime mismatch: expected ${nodeVersion}, got ${actualNode}`);
  }
  return {
    ok: errors.length === 0,
    nodeVersion,
    actualNode,
    pnpmVersion,
    errors,
  };
}
