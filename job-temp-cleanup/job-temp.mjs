import { appendFileSync, lstatSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

const JOB_TMP_NAME = /^fleet-job\.[A-Za-z0-9]{12}$/u;

function permissions(info) {
  return info.mode & 0o7777;
}

function assertNormalizedAbsolutePath(value, label) {
  if (typeof value !== "string" || value.length === 0 || /[\r\n\0]/u.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  if (!path.isAbsolute(value) || path.normalize(value) !== value || value !== path.resolve(value)) {
    throw new Error(`${label} must be a normalized absolute path`);
  }
  return value;
}

function validateRoot(root, expectedUid, expectedMode) {
  assertNormalizedAbsolutePath(root, "fleet job temp root");
  const info = lstatSync(root);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    realpathSync.native(root) !== root ||
    info.uid !== expectedUid ||
    permissions(info) !== expectedMode
  ) {
    throw new Error(`fleet job temp root metadata is unsafe: ${root}`);
  }
}

export function validateJobTemp(
  jobTmp,
  {
    root,
    expectedUid = process.getuid(),
    rootExpectedUid = 0,
    rootExpectedMode = 0o3730,
  } = {},
) {
  assertNormalizedAbsolutePath(root, "fleet job temp root");
  if (
    typeof jobTmp !== "string" ||
    !path.isAbsolute(jobTmp) ||
    path.dirname(jobTmp) !== root ||
    !JOB_TMP_NAME.test(path.basename(jobTmp))
  ) {
    throw new Error("fleet job temp path is outside the owned namespace");
  }
  validateRoot(root, rootExpectedUid, rootExpectedMode);
  const info = lstatSync(jobTmp);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== expectedUid ||
    permissions(info) !== 0o700
  ) {
    throw new Error(`fleet job temp metadata is unsafe: ${jobTmp}`);
  }
  return jobTmp;
}

export function registerJobTemp({
  jobTmp = process.env.INPUT_PATH,
  root = process.env.INPUT_ROOT,
  stateFile = process.env.GITHUB_STATE,
  ...validation
} = {}) {
  const validatedRoot = assertNormalizedAbsolutePath(root, "fleet job temp root");
  const validated = validateJobTemp(jobTmp, { root: validatedRoot, ...validation });
  if (typeof stateFile !== "string" || stateFile.length === 0) {
    throw new Error("GITHUB_STATE is unavailable for fleet job temp cleanup");
  }
  appendFileSync(
    stateFile,
    `fleet_job_tmp=${validated}\nfleet_job_tmp_root=${validatedRoot}\n`,
    { encoding: "utf8" },
  );
  return { path: validated, root: validatedRoot };
}

export function cleanupJobTemp({
  jobTmp = process.env.STATE_fleet_job_tmp,
  root = process.env.STATE_fleet_job_tmp_root,
  expectedUid = process.getuid(),
  rootExpectedUid = 0,
  rootExpectedMode = 0o3730,
} = {}) {
  assertNormalizedAbsolutePath(root, "fleet job temp root");
  if (
    typeof jobTmp !== "string" ||
    !path.isAbsolute(jobTmp) ||
    path.dirname(jobTmp) !== root ||
    !JOB_TMP_NAME.test(path.basename(jobTmp))
  ) {
    throw new Error("fleet job temp cleanup state is outside the owned namespace");
  }
  validateRoot(root, rootExpectedUid, rootExpectedMode);
  try {
    validateJobTemp(jobTmp, { root, expectedUid, rootExpectedUid, rootExpectedMode });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { removed: false, path: jobTmp };
    }
    throw error;
  }
  rmSync(jobTmp, { recursive: true, force: false });
  return { removed: true, path: jobTmp };
}
