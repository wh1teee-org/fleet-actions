#!/usr/bin/env node
// Canonical pnpm store mutex (parameterized via systemLockRoot / runner env vars).
import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LOCK_BASENAME = "fleet-pnpm-store.lock";
const DEFAULT_LOCK_WAIT_SECONDS = 180;
const MAX_LOCK_WAIT_SECONDS = 300;

function requiredSystemAcl(groupName = process.env.FLEET_CI_CACHE_GROUP ?? "ci-cache") {
  return new Set([
    "group::rwx",
    `group:${groupName}:rwx`,
    "mask::rwx",
    "default:group::rwx",
    `default:group:${groupName}:rwx`,
    "default:mask::rwx",
  ]);
}

function fail(message) {
  throw new Error(message);
}

export function assertNormalizedAbsolutePath(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    fail(`${label} is invalid`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x1f || codeUnit === 0x7f) fail(`${label} is invalid`);
  }
  if (!path.isAbsolute(value) || path.normalize(value) !== value || value !== path.resolve(value)) {
    fail(`${label} must be a normalized absolute path`);
  }
}

function assertStableDirectory(root) {
  const linkInfo = lstatSync(root);
  if (!linkInfo.isDirectory() || linkInfo.isSymbolicLink()) fail("pnpm lock root must be a real directory");
  if (realpathSync.native(root) !== root) fail("pnpm lock root must not traverse symlinks");
  const pathInfo = statSync(root);
  if (pathInfo.dev !== linkInfo.dev || pathInfo.ino !== linkInfo.ino) fail("pnpm lock root identity changed");
  return pathInfo;
}

function assertSystemRootMetadata(rootInfo, { expectedUid, expectedGid, aclText, groupName }) {
  const mode = rootInfo.mode & 0o7777;
  if (rootInfo.uid !== expectedUid || rootInfo.gid !== expectedGid) {
    fail("pnpm lock root ownership contract failed");
  }
  if (mode !== 0o2775) fail("pnpm lock root mode contract failed");
  if (aclText !== undefined) {
    const aclLines = new Set(String(aclText).split(/\r?\n/u).filter(Boolean));
    for (const required of requiredSystemAcl(groupName)) {
      if (!aclLines.has(required)) fail("pnpm lock root ACL contract failed");
    }
  } else if (process.env.FLEET_CI_CACHE_ACL_VERIFIED !== "1") {
    fail("pnpm cache ACL attestation contract failed");
  }
}

function resolveSystemGid(configuredExpectedGid) {
  const configured = configuredExpectedGid ?? process.env.FLEET_CI_CACHE_GID;
  let expectedGid;
  if (typeof configured === "number" && Number.isSafeInteger(configured) && configured >= 0) {
    expectedGid = configured;
  } else if (typeof configured === "string" && /^\d+$/u.test(configured)) {
    expectedGid = Number(configured);
  } else {
    fail("trusted cache GID contract failed");
  }
  if (!Number.isSafeInteger(expectedGid) || expectedGid < 0) fail("trusted cache GID contract failed");
  const processGroups = new Set(process.getgroups());
  processGroups.add(process.getgid());
  if (!processGroups.has(expectedGid)) {
    fail("pnpm lock root group access contract failed");
  }
  return expectedGid;
}

function assertMappedSystemStoreMetadata(rootInfo, { expectedGid, aclText, groupName }) {
  const mode = rootInfo.mode & 0o7777;
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (currentUid === null || rootInfo.uid !== currentUid || rootInfo.gid !== expectedGid) {
    fail("pnpm store view mapped ownership contract failed");
  }
  if (mode !== 0o2775) fail("pnpm store view mode contract failed");
  if (aclText !== undefined) {
    const aclLines = new Set(String(aclText).split(/\r?\n/u).filter(Boolean));
    for (const required of requiredSystemAcl(groupName)) {
      if (!aclLines.has(required)) fail("pnpm store view ACL contract failed");
    }
  } else if (process.env.FLEET_CI_CACHE_ACL_VERIFIED !== "1") {
    fail("pnpm cache ACL attestation contract failed");
  }
}

function assertIsolatedRootMetadata(rootInfo) {
  const mode = rootInfo.mode & 0o777;
  if (rootInfo.uid !== process.getuid()) fail("isolated pnpm lock root ownership contract failed");
  if ((mode & 0o700) !== 0o700 || (mode & 0o077) !== 0) {
    fail("isolated pnpm lock root mode contract failed");
  }
}

function openCanonicalLock(lockFile, expectedGid, mode) {
  let descriptor;
  let created = false;
  const createFlags =
    constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW;
  try {
    descriptor = openSync(lockFile, createFlags, mode);
    created = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    descriptor = openSync(lockFile, constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW);
  }
  try {
    if (created) fchmodSync(descriptor, mode);
    const descriptorInfo = fstatSync(descriptor);
    const linkInfo = lstatSync(lockFile);
    if (!descriptorInfo.isFile() || !linkInfo.isFile() || linkInfo.isSymbolicLink()) {
      fail("pnpm lock file must be a real regular file");
    }
    if (descriptorInfo.dev !== linkInfo.dev || descriptorInfo.ino !== linkInfo.ino) {
      fail("pnpm lock file identity changed");
    }
    if (descriptorInfo.gid !== expectedGid || (descriptorInfo.mode & 0o777) !== mode) {
      fail("pnpm lock file metadata contract failed");
    }
  } finally {
    closeSync(descriptor);
  }
}

function resolveDefaultSystemLockRoot(storeDir) {
  const configured =
    process.env.FLEET_PNPM_LOCK_SYSTEM_ROOT ||
    (process.env.FLEET_PNPM_PHYSICAL_STORE_DIR
      ? path.dirname(process.env.FLEET_PNPM_PHYSICAL_STORE_DIR)
      : "") ||
    (process.env.CI_PNPM_PHYSICAL_STORE_DIR
      ? path.dirname(process.env.CI_PNPM_PHYSICAL_STORE_DIR)
      : "");
  if (configured) return path.resolve(configured);
  return path.dirname(storeDir);
}

export function prepareCanonicalLock({
  policy,
  storeDir,
  githubEnv,
  systemLockRoot,
  expectedUid = 0,
  expectedGid,
  aclText,
  groupName,
  metadataOverride,
  storeAclText,
  storeMetadataOverride,
  physicalStoreMetadataOverride,
  beforeLockOpen,
}) {
  if (policy !== "system" && policy !== "isolated") fail("unsupported pnpm lock policy");
  assertNormalizedAbsolutePath(storeDir, "pnpm store");
  assertNormalizedAbsolutePath(githubEnv, "GitHub environment file");
  let lockRoot;
  let lockMode;
  let lockGid;
  let rootInfo;
  const resolvedSystemRoot = policy === "system" ? (systemLockRoot ?? resolveDefaultSystemLockRoot(storeDir)) : undefined;

  if (policy === "system") {
    assertNormalizedAbsolutePath(resolvedSystemRoot, "pnpm lock root");
    lockRoot = resolvedSystemRoot;
    rootInfo = assertStableDirectory(lockRoot);
    expectedGid = resolveSystemGid(expectedGid);
    assertSystemRootMetadata(metadataOverride ?? rootInfo, { expectedUid, expectedGid, aclText, groupName });
    const physicalStoreDir = path.join(resolvedSystemRoot, "store");
    const physicalStoreInfo = assertStableDirectory(physicalStoreDir);
    const physicalMetadata =
      physicalStoreMetadataOverride ??
      (storeDir === physicalStoreDir ? storeMetadataOverride : undefined) ??
      physicalStoreInfo;
    assertSystemRootMetadata(physicalMetadata, {
      expectedUid,
      expectedGid,
      aclText: storeAclText ?? aclText,
      groupName,
    });
    if (storeDir !== physicalStoreDir) {
      const storeInfo = assertStableDirectory(storeDir);
      const mappedMetadata = storeMetadataOverride ?? storeInfo;
      if (mappedMetadata.dev !== physicalMetadata.dev || mappedMetadata.ino !== physicalMetadata.ino) {
        fail("pnpm store is outside the canonical lock root");
      }
      assertMappedSystemStoreMetadata(mappedMetadata, {
        expectedGid,
        aclText: storeAclText ?? aclText,
        groupName,
      });
    }
    lockMode = 0o664;
    lockGid = expectedGid;
  } else {
    const storeInfo = assertStableDirectory(storeDir);
    lockRoot = path.join(storeDir, ".fleet-locks");
    try {
      mkdirSync(lockRoot, { recursive: false, mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const rootDescriptor = openSync(
      lockRoot,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const openedRootInfo = fstatSync(rootDescriptor);
      if (!openedRootInfo.isDirectory()) fail("pnpm lock root must be a real directory");
      if (openedRootInfo.uid !== process.getuid()) {
        fail("isolated pnpm lock root ownership contract failed");
      }
      fchmodSync(rootDescriptor, 0o700);
      rootInfo = fstatSync(rootDescriptor);
      const pathRootInfo = assertStableDirectory(lockRoot);
      if (pathRootInfo.dev !== rootInfo.dev || pathRootInfo.ino !== rootInfo.ino) {
        fail("pnpm lock root identity changed");
      }
    } finally {
      closeSync(rootDescriptor);
    }
    assertIsolatedRootMetadata(rootInfo);
    lockMode = 0o600;
    lockGid = rootInfo.gid;
    const storeAfter = statSync(storeDir);
    if (storeInfo.dev !== storeAfter.dev || storeInfo.ino !== storeAfter.ino) {
      fail("isolated pnpm store identity changed");
    }
  }
  const lockFile = path.join(lockRoot, LOCK_BASENAME);
  beforeLockOpen?.();
  openCanonicalLock(lockFile, lockGid, lockMode);
  const rootAfter = assertStableDirectory(lockRoot);
  if (rootAfter.dev !== rootInfo.dev || rootAfter.ino !== rootInfo.ino) fail("pnpm lock root identity changed");
  appendFileSync(
    githubEnv,
    [
      `FLEET_PNPM_LOCK_POLICY=${policy}`,
      `FLEET_PNPM_LOCK_ROOT=${lockRoot}`,
      `FLEET_PNPM_LOCK_FILE=${lockFile}`,
      ...(policy === "system" ? [`FLEET_PNPM_LOCK_SYSTEM_ROOT=${resolvedSystemRoot}`] : []),
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    lockRoot,
    lockFile,
    storeDir,
    physicalStoreDir: policy === "system" ? path.join(resolvedSystemRoot, "store") : storeDir,
  };
}

function expectedContext({
  policy,
  lockRoot,
  lockFile,
  systemLockRoot,
  expectedUid = 0,
  expectedGid: configuredExpectedGid,
  aclText,
  groupName,
  metadataOverride,
  storeAclText,
  storeMetadataOverride,
}) {
  assertNormalizedAbsolutePath(lockRoot, "pnpm lock root");
  assertNormalizedAbsolutePath(lockFile, "pnpm lock file");
  if (path.join(lockRoot, LOCK_BASENAME) !== lockFile) fail("pnpm lock file is not canonical");
  const rootInfo = assertStableDirectory(lockRoot);
  let expectedMode;
  let expectedGid;
  let storeInfo;
  if (policy === "system") {
    const allowlistedRoot = systemLockRoot ?? process.env.FLEET_PNPM_LOCK_SYSTEM_ROOT ?? lockRoot;
    assertNormalizedAbsolutePath(allowlistedRoot, "system pnpm lock root");
    if (lockRoot !== allowlistedRoot) fail("system pnpm lock root is not allowlisted");
    expectedGid = resolveSystemGid(configuredExpectedGid);
    assertSystemRootMetadata(metadataOverride ?? rootInfo, {
      expectedUid,
      expectedGid,
      aclText,
      groupName,
    });
    const storeRoot = path.join(lockRoot, "store");
    storeInfo = assertStableDirectory(storeRoot);
    assertSystemRootMetadata(storeMetadataOverride ?? storeInfo, {
      expectedUid,
      expectedGid,
      aclText: storeAclText ?? aclText,
      groupName,
    });
    expectedMode = 0o664;
  } else if (policy === "isolated") {
    if (path.basename(lockRoot) !== ".fleet-locks") {
      fail("isolated pnpm lock root is not canonical");
    }
    storeInfo = assertStableDirectory(path.dirname(lockRoot));
    assertIsolatedRootMetadata(rootInfo);
    expectedGid = rootInfo.gid;
    expectedMode = 0o600;
  } else {
    fail("unsupported pnpm lock policy");
  }
  const linkInfo = lstatSync(lockFile);
  const fileInfo = statSync(lockFile);
  if (!linkInfo.isFile() || linkInfo.isSymbolicLink() || !fileInfo.isFile()) {
    fail("pnpm lock file must be a real regular file");
  }
  if (linkInfo.dev !== fileInfo.dev || linkInfo.ino !== fileInfo.ino) fail("pnpm lock file identity changed");
  if (fileInfo.gid !== expectedGid || (fileInfo.mode & 0o777) !== expectedMode) {
    fail("pnpm lock file metadata contract failed");
  }
  return {
    rootInfo,
    fileInfo,
    identity: [rootInfo, storeInfo, fileInfo]
      .filter(Boolean)
      .map((info) => `${info.dev}:${info.ino}`)
      .join(":"),
  };
}

export function verifyHeldLock({ descriptor, expectedIdentity, ...contextOptions }) {
  const context = expectedContext(contextOptions);
  if (expectedIdentity !== undefined && context.identity !== expectedIdentity) {
    fail("pnpm lock identity changed");
  }
  const descriptorInfo = fstatSync(descriptor);
  if (descriptorInfo.dev !== context.fileInfo.dev || descriptorInfo.ino !== context.fileInfo.ino) {
    fail("pnpm lock descriptor identity changed");
  }
  return context.identity;
}

function acquireCanonicalLock({
  policy,
  lockRoot,
  lockFile,
  systemLockRoot,
  flockBin,
  beforeLockOpen,
  spawnSyncImpl = spawnSync,
}) {
  assertNormalizedAbsolutePath(flockBin, "flock executable");
  const initialContext = expectedContext({ policy, lockRoot, lockFile, systemLockRoot });
  beforeLockOpen?.();
  const descriptor = openSync(lockFile, constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const identity = verifyHeldLock({
      policy,
      lockRoot,
      lockFile,
      systemLockRoot,
      descriptor,
      expectedIdentity: initialContext.identity,
    });
    const rawWaitSeconds = process.env.FLEET_PNPM_LOCK_WAIT_SECONDS ?? String(DEFAULT_LOCK_WAIT_SECONDS);
    if (!/^\d+$/u.test(rawWaitSeconds)) fail("invalid canonical mutex wait timeout");
    const requestedWaitSeconds = Number(rawWaitSeconds);
    if (!Number.isSafeInteger(requestedWaitSeconds) || requestedWaitSeconds <= 0) {
      fail("invalid canonical mutex wait timeout");
    }
    const waitSeconds = Math.min(requestedWaitSeconds, MAX_LOCK_WAIT_SECONDS);
    const lockResult = spawnSyncImpl(flockBin, ["-w", String(waitSeconds), "-x", "3"], {
      env: process.env,
      stdio: ["ignore", "inherit", "inherit", descriptor],
    });
    if (lockResult.error) {
      fail(
        `could not acquire the canonical mutex: reason=pnpm_store_mutex_exec_error ` +
          `wait_timeout_seconds=${waitSeconds} lock_file=${lockFile}`,
      );
    }
    if (lockResult.status !== 0) {
      fail(
        `could not acquire the canonical mutex: reason=pnpm_store_mutex_busy ` +
          `wait_timeout_seconds=${waitSeconds} lock_file=${lockFile}`,
      );
    }
    verifyHeldLock({ policy, lockRoot, lockFile, systemLockRoot, descriptor, expectedIdentity: identity });
    return { descriptor, identity };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

export function withCanonicalLock(options, callback) {
  if (typeof callback !== "function") fail("canonical mutex callback is required");
  const { policy, lockRoot, lockFile, systemLockRoot } = options;
  const { descriptor, identity } = acquireCanonicalLock(options);
  let result;
  let callbackError;
  try {
    result = callback();
  } catch (error) {
    callbackError = error;
  }
  let verificationError;
  try {
    verifyHeldLock({
      policy,
      lockRoot,
      lockFile,
      systemLockRoot,
      descriptor,
      expectedIdentity: identity,
    });
  } catch (error) {
    verificationError = error;
  } finally {
    closeSync(descriptor);
  }
  if (callbackError && verificationError) {
    throw new AggregateError(
      [callbackError, verificationError],
      "canonical pnpm mutex callback and identity verification failed",
    );
  }
  if (callbackError) throw callbackError;
  if (verificationError) throw verificationError;
  return result;
}

export function runWithCanonicalLock({
  policy,
  lockRoot,
  lockFile,
  systemLockRoot,
  flockBin,
  command,
  beforeLockOpen,
  spawnSyncImpl = spawnSync,
}) {
  if (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string")) {
    fail("invalid locked command");
  }
  const { descriptor, identity } = acquireCanonicalLock({
    policy,
    lockRoot,
    lockFile,
    systemLockRoot,
    flockBin,
    beforeLockOpen,
    spawnSyncImpl,
  });
  try {
    const commandResult = spawnSyncImpl(command[0], command.slice(1), {
      env: process.env,
      stdio: "inherit",
    });
    const commandStatus = typeof commandResult.status === "number" ? commandResult.status : 1;
    let verificationError;
    try {
      verifyHeldLock({ policy, lockRoot, lockFile, systemLockRoot, descriptor, expectedIdentity: identity });
    } catch (error) {
      verificationError = error;
    }
    if (commandStatus !== 0) {
      if (verificationError) {
        console.error(
          `pnpm shared lock: ${verificationError instanceof Error ? verificationError.message : "verification failed"}`,
        );
      }
      return commandStatus;
    }
    if (verificationError) throw verificationError;
    return 0;
  } finally {
    closeSync(descriptor);
  }
}

function main(args) {
  const [command, ...rest] = args;
  if (command === "prepare") {
    const [policy, storeDir, githubEnv, systemLockRoot] = rest;
    if (!policy || !storeDir || !githubEnv || rest.length < 3 || rest.length > 4) {
      fail("invalid prepare arguments");
    }
    const result = prepareCanonicalLock({
      policy,
      storeDir,
      githubEnv,
      ...(systemLockRoot ? { systemLockRoot } : {}),
    });
    process.stdout.write(`${result.lockFile}\n`);
    return;
  }
  if (command === "verify-file") {
    const [policy, lockRoot, lockFile] = rest;
    if (!policy || !lockRoot || !lockFile || rest.length !== 3) fail("invalid verify-file arguments");
    process.stdout.write(`${expectedContext({ policy, lockRoot, lockFile }).identity}\n`);
    return;
  }
  if (command === "verify-held") {
    const [policy, lockRoot, lockFile, descriptorText, expectedIdentity] = rest;
    if (
      !policy ||
      !lockRoot ||
      !lockFile ||
      !/^\d+$/u.test(descriptorText ?? "") ||
      !expectedIdentity ||
      rest.length !== 5
    ) {
      fail("invalid verify-held arguments");
    }
    verifyHeldLock({
      policy,
      lockRoot,
      lockFile,
      descriptor: Number(descriptorText),
      expectedIdentity,
    });
    return;
  }
  if (command === "run") {
    const separator = rest.indexOf("--");
    const [policy, lockRoot, lockFile, flockBin] = rest;
    const lockedCommand = separator >= 0 ? rest.slice(separator + 1) : [];
    if (!policy || !lockRoot || !lockFile || !flockBin || separator !== 4 || lockedCommand.length === 0) {
      fail("invalid run arguments");
    }
    return runWithCanonicalLock({ policy, lockRoot, lockFile, flockBin, command: lockedCommand });
  }
  fail("unsupported pnpm shared lock command");
}

if (import.meta.main || (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]))) {
  try {
    const status = main(process.argv.slice(2));
    if (typeof status === "number") process.exitCode = status;
  } catch (error) {
    console.error(`pnpm shared lock: ${error instanceof Error ? error.message : "unknown failure"}`);
    process.exitCode = 1;
  }
}
