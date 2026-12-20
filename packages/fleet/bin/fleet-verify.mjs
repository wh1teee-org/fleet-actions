#!/usr/bin/env node
// Fleet vNext CLI: dynamic zero-hardcode runtime & contract verifier.
import path from "node:path";
import { verifyRuntimeContract } from "../src/verify.mjs";
import { verifyNodeRuntime } from "../src/verify-node-runtime.mjs";

function parseArgs(argv) {
  const options = {
    mode: "all",
    repoRoot: process.cwd(),
    requireInstalled: undefined,
    allowLegacyLock: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      options.mode = argv[++i];
    } else if (arg === "--repo-root") {
      options.repoRoot = argv[++i];
    } else if (arg === "--require-installed") {
      options.requireInstalled = true;
    } else if (arg === "--allow-legacy-lock") {
      options.allowLegacyLock = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: fleet-verify [--mode all|runtime|contract] [--repo-root <dir>] [--require-installed] [--allow-legacy-lock] [--json]",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!["all", "runtime", "contract"].includes(options.mode)) {
    throw new Error(`invalid --mode "${options.mode}" (expected all, runtime, or contract)`);
  }
  options.repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  const errors = [];
  let runtimeResult = null;
  let contractResult = null;

  if (options.mode === "runtime" || options.mode === "all") {
    runtimeResult = verifyNodeRuntime(options.repoRoot);
    errors.push(...runtimeResult.errors);
  }
  if (options.mode === "contract" || options.mode === "all") {
    contractResult = verifyRuntimeContract(options.repoRoot, {
      requireInstalled: options.requireInstalled,
      allowLegacyLock: options.allowLegacyLock,
    });
    errors.push(...contractResult.errors);
  }

  const output = {
    ok: errors.length === 0,
    mode: options.mode,
    root: options.repoRoot,
    ...(runtimeResult ? { runtime: runtimeResult } : {}),
    ...(contractResult ? { contract: contractResult } : {}),
    errors,
  };

  if (options.json) {
    console.log(JSON.stringify(output, null, 2));
  } else if (output.ok) {
    console.log(`[fleet-verify] ok (mode=${options.mode})`);
  } else {
    console.error(`[fleet-verify] failed (mode=${options.mode})\n- ${errors.join("\n- ")}`);
  }

  if (!output.ok) process.exitCode = 1;
} catch (error) {
  console.error(`[fleet-verify] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
