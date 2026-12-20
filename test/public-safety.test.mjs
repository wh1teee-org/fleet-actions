import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function walk(dir, results = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, results);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

const FORBIDDEN_PATTERNS = [
  { label: "RFC1918 10.x IP", re: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/u },
  { label: "RFC1918 192.168.x IP", re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/u },
  { label: "RFC1918 172.16-31.x IP", re: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/u },
  { label: "Tailnet hostname", re: /\.ts\.net\b/iu },
  { label: "Private key marker", re: /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/u },
  { label: "GitHub token", re: /\b(?:github_pat_[A-Za-z0-9_]+|gh[opsu]_[A-Za-z0-9]{20,})\b/u },
  { label: "Hardcoded host cache root", re: /\/(?:var\/cache\/ci|srv\/ci-cache)\b/u },
  { label: "Hardcoded legacy dual verifier", re: /verify-typescript-dual/u },
  { label: "Hardcoded legacy generated dir", re: /\.fleet\/generated\b/u },
];

test("repository contains zero private infrastructure paths, IPs, hostnames, or secrets", async () => {
  const files = await walk(ROOT);
  const violations = [];
  for (const full of files) {
    const rel = path.relative(ROOT, full);
    if (rel === "test/public-safety.test.mjs") continue;
    const content = await readFile(full, "utf8");
    for (const { label, re } of FORBIDDEN_PATTERNS) {
      if (re.test(content)) {
        violations.push(`${rel}: matched forbidden ${label}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
