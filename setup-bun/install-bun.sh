#!/usr/bin/env bash
# Fleet vNext Bun installer/activator with preinstalled binary reuse and SHA-256 verification.
set -euo pipefail

: "${FLEET_BUN_VERSION:?}"

candidate_bin=""
for candidate in "${FLEET_BUN_BIN_INPUT:-}" "${FLEET_BUN_BIN:-}" "$(command -v bun 2>/dev/null || true)"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    installed_version="$("$candidate" --version 2>/dev/null || true)"
    if [[ "$installed_version" == "$FLEET_BUN_VERSION" ]]; then
      candidate_bin="$candidate"
      break
    fi
  fi
done

if [[ -n "$candidate_bin" ]]; then
  bin_dir="$(dirname "$candidate_bin")"
  if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n' "$bin_dir" >> "$GITHUB_PATH"
  fi
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf 'FLEET_BUN_BIN=%s\n' "$candidate_bin" >> "$GITHUB_ENV"
  fi
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'bun-bin=%s\n' "$candidate_bin" >> "$GITHUB_OUTPUT"
    printf 'cache-hit=true\n' >> "$GITHUB_OUTPUT"
  fi
  printf 'reused bun %s at %s\n' "$FLEET_BUN_VERSION" "$candidate_bin"
  exit 0
fi

os_name="$(uname -s)"
arch_name="$(uname -m)"
case "$os_name" in
  Linux) target_os="linux" ;;
  Darwin) target_os="darwin" ;;
  *)
    printf 'unsupported operating system for Bun setup: %s\n' "$os_name" >&2
    exit 1
    ;;
esac
case "$arch_name" in
  x86_64|amd64) target_arch="x64" ;;
  arm64|aarch64) target_arch="aarch64" ;;
  *)
    printf 'unsupported architecture for Bun setup: %s\n' "$arch_name" >&2
    exit 1
    ;;
esac

asset_name="bun-${target_os}-${target_arch}.zip"
tool_root="${RUNNER_TOOL_CACHE:-${RUNNER_TEMP:?}}/bun/${FLEET_BUN_VERSION}/${target_os}-${target_arch}"
cached_bin="$tool_root/bin/bun"

if [[ -x "$cached_bin" && "$("$cached_bin" --version 2>/dev/null || true)" == "$FLEET_BUN_VERSION" ]]; then
  cache_hit=true
else
  cache_hit=false
  work_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/fleet-bun.XXXXXXXXXXXX")"
  trap 'rm -rf -- "$work_dir"' EXIT
  base_url="https://github.com/oven-sh/bun/releases/download/bun-v${FLEET_BUN_VERSION}"
  curl -fsSL --retry 3 --retry-delay 2 -o "$work_dir/$asset_name" "${base_url}/${asset_name}"
  curl -fsSL --retry 3 --retry-delay 2 -o "$work_dir/SHASUMS256.txt" "${base_url}/SHASUMS256.txt"

  expected_sha="$(awk -v name="$asset_name" '$2 == name { print $1; exit }' "$work_dir/SHASUMS256.txt")"
  if [[ ! "$expected_sha" =~ ^[0-9a-f]{64}$ ]]; then
    printf 'unable to find SHA-256 entry for %s in Bun release SHASUMS256.txt\n' "$asset_name" >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual_sha="$(sha256sum "$work_dir/$asset_name" | awk '{ print $1 }')"
  else
    actual_sha="$(shasum -a 256 "$work_dir/$asset_name" | awk '{ print $1 }')"
  fi
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    printf 'Bun archive SHA-256 mismatch: expected %s, got %s\n' "$expected_sha" "$actual_sha" >&2
    exit 1
  fi

  unzip -q "$work_dir/$asset_name" -d "$work_dir/extract"
  extracted_bin="$work_dir/extract/bun-${target_os}-${target_arch}/bun"
  test -f "$extracted_bin"
  chmod 0755 "$extracted_bin"
  test "$("$extracted_bin" --version)" = "$FLEET_BUN_VERSION"

  mkdir -p "$tool_root/bin"
  mv -f -- "$extracted_bin" "$cached_bin"
fi

if [[ -n "${GITHUB_PATH:-}" ]]; then
  printf '%s\n' "$tool_root/bin" >> "$GITHUB_PATH"
fi
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'FLEET_BUN_BIN=%s\n' "$cached_bin" >> "$GITHUB_ENV"
fi
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'bun-bin=%s\n' "$cached_bin" >> "$GITHUB_OUTPUT"
  printf 'cache-hit=%s\n' "$cache_hit" >> "$GITHUB_OUTPUT"
fi
printf 'ready bun %s at %s (cache-hit=%s)\n' "$FLEET_BUN_VERSION" "$cached_bin" "$cache_hit"
