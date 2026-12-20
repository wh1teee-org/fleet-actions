#!/usr/bin/env bash
# Fleet vNext pnpm + Corepack bootstrapper (parameterized via runner env vars).
set -euo pipefail

: "${FLEET_CACHE_PROFILE:?}"
: "${FLEET_COREPACK_VERSION:?}"
: "${FLEET_NODE_VERSION:?}"
: "${FLEET_PACKAGE_MANAGER:?}"
: "${FLEET_PNPM_VERSION:?}"
: "${FLEET_WORKSPACE:?}"
: "${RUNNER_TEMP:?}"

cd "$FLEET_WORKSPACE"

export FLEET_CACHE_PROFILE_OVERRIDE="$FLEET_CACHE_PROFILE"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bootstrap_plan="$(node "$script_dir/resolve-toolchain.mjs" --bootstrap-plan)"
IFS=$'\t' read -r planned_corepack planned_store planned_physical_store planned_gvs planned_shared planned_mode <<< "$bootstrap_plan"
: "${planned_corepack:?}" "${planned_store:?}" "${planned_physical_store:?}" "${planned_gvs:?}" "${planned_shared:?}" "${planned_mode:?}"

enable_gvs="$planned_gvs"
corepack_home="$planned_corepack"
store_dir="$planned_store"
physical_store_dir="$planned_physical_store"
host_bootstrap=""
managed_node_root="${FLEET_MANAGED_NODE_ROOT:-}"
allow_corepack_fallback=true
activate_global_package_manager=false

if [[ "$planned_shared" == "false" ]]; then
  activate_global_package_manager=true
fi

if [[ "$planned_mode" == "self-hosted-shared" ]]; then
  # If a UID-mapped store view exists alongside the physical store and no explicit
  # per-job store view was already injected, use the UID view for safe ownership.
  if [[ "$store_dir" == "$physical_store_dir" ]]; then
    store_views_root="${FLEET_PNPM_STORE_VIEWS_DIR:-${physical_store_dir%/*}/store-views}"
    uid_view="$store_views_root/$(id -u)"
    if [[ -d "$uid_view" && ! -L "$uid_view" ]]; then
      store_dir="$uid_view"
    fi
  fi
  if [[ "${FLEET_BOOTSTRAP_PLAN_ONLY:-0}" != "1" ]]; then
    if [[ -L "$store_dir" ]]; then
      printf 'managed pnpm store dir must not be a symlink: %s\n' "$store_dir" >&2
      exit 1
    fi
  fi
  host_bootstrap="${FLEET_PNPM_BOOTSTRAP:-${CI_PNPM_BOOTSTRAP:-}}"
  if [[ -z "$host_bootstrap" && -x /usr/local/sbin/ci-pnpm-store-bootstrap ]]; then
    host_bootstrap="/usr/local/sbin/ci-pnpm-store-bootstrap"
  fi
  if [[ -n "$managed_node_root" ]]; then
    allow_corepack_fallback=false
  fi
  if [[ -n "$host_bootstrap" && "${FLEET_COREPACK_ALLOW_NETWORK:-0}" != "1" ]]; then
    export COREPACK_ENABLE_NETWORK=0
  fi
fi

if [[ "${FLEET_BOOTSTRAP_PLAN_ONLY:-0}" == "1" ]]; then
  printf '{"cacheProfile":"%s","corepackHome":"%s","effectiveMode":"%s","enableGlobalVirtualStore":%s,"node":"%s","packageManager":"%s","physicalStoreDir":"%s","pnpm":"%s","storeDir":"%s"}\n' \
    "$FLEET_CACHE_PROFILE" "$corepack_home" "$planned_mode" "$enable_gvs" "$FLEET_NODE_VERSION" \
    "$FLEET_PACKAGE_MANAGER" "$physical_store_dir" "$FLEET_PNPM_VERSION" "$store_dir"
  exit 0
fi

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
actual_node_version="$(node -p 'process.versions.node')"
if [[ "$actual_node_version" != "$FLEET_NODE_VERSION" ]]; then
  printf 'bootstrap-pnpm: Node.js version mismatch: expected %s, got %s\n' "$FLEET_NODE_VERSION" "$actual_node_version" >&2
  exit 1
fi
mkdir -p "$corepack_home" "$store_dir"
export COREPACK_HOME="$corepack_home"

if [[ -n "$host_bootstrap" ]]; then
  if [[ ! -x "$host_bootstrap" ]]; then
    printf 'bootstrap-pnpm: host bootstrap helper is not executable: %s\n' "$host_bootstrap" >&2
    exit 1
  fi
  host_bootstrap_args=()
  if [[ "$store_dir" != "$physical_store_dir" ]]; then
    host_bootstrap_args=(--access-only)
  fi
  host_bootstrap_status=0
  env \
    COREPACK_HOME="$corepack_home" \
    COREPACK_VERSION="$FLEET_COREPACK_VERSION" \
    PNPM_VERSION="$FLEET_PNPM_VERSION" \
    STORE_DIR="$physical_store_dir" \
    "$host_bootstrap" "${host_bootstrap_args[@]}" || host_bootstrap_status=$?
  if (( host_bootstrap_status != 0 )); then
    printf 'bootstrap-pnpm: host bootstrap failed (exit=%s helper=%s args=%q corepack_home=%s store_dir=%s physical_store_dir=%s)\n' \
      "$host_bootstrap_status" "$host_bootstrap" "${host_bootstrap_args[*]:-<none>}" \
      "$corepack_home" "$store_dir" "$physical_store_dir" >&2
    exit "$host_bootstrap_status"
  fi
fi

corepack_cmd=(corepack)
current_corepack_version="$(corepack --version 2>/dev/null || true)"
if [[ -n "$managed_node_root" ]]; then
  managed_node="$managed_node_root/bin/node"
  managed_corepack_js="$managed_node_root/lib/node_modules/corepack/dist/corepack.js"
  if [[ ! -x "$managed_node" || ! -f "$managed_corepack_js" ]]; then
    printf 'bootstrap-pnpm: managed node/corepack missing under %s\n' "$managed_node_root" >&2
    exit 1
  fi
  managed_node_actual="$("$managed_node" -p 'process.versions.node')"
  managed_corepack_actual="$("$managed_node" "$managed_corepack_js" --version)"
  if [[ "$managed_node_actual" != "$FLEET_NODE_VERSION" || "$managed_corepack_actual" != "$FLEET_COREPACK_VERSION" ]]; then
    printf 'bootstrap-pnpm: managed toolchain mismatch: node=%s (want %s) corepack=%s (want %s)\n' \
      "$managed_node_actual" "$FLEET_NODE_VERSION" "$managed_corepack_actual" "$FLEET_COREPACK_VERSION" >&2
    exit 1
  fi
  corepack_cmd=("$managed_node" "$managed_corepack_js")
  printf '%s\n' "$managed_node_root/bin" >> "$GITHUB_PATH"
elif ! command -v corepack >/dev/null 2>&1 || [[ "$current_corepack_version" != "$FLEET_COREPACK_VERSION" ]]; then
  if [[ "$allow_corepack_fallback" != "true" ]]; then
    printf 'bootstrap-pnpm: host Corepack mismatch after bootstrap: expected %s, got %s\n' \
      "$FLEET_COREPACK_VERSION" "${current_corepack_version:-<missing>}" >&2
    exit 1
  fi
  corepack_prefix="${RUNNER_TEMP}/corepack-runtime"
  npm --prefix "$corepack_prefix" --force --ignore-scripts --no-audit --no-fund install \
    "corepack@$FLEET_COREPACK_VERSION"
  corepack_js="$corepack_prefix/node_modules/corepack/dist/corepack.js"
  if [[ ! -f "$corepack_js" ]]; then
    printf 'bootstrap-pnpm: fallback corepack.js missing at %s\n' "$corepack_js" >&2
    exit 1
  fi
  fallback_corepack_version="$(node "$corepack_js" --version)"
  if [[ "$fallback_corepack_version" != "$FLEET_COREPACK_VERSION" ]]; then
    printf 'bootstrap-pnpm: fallback corepack mismatch: expected %s, got %s\n' \
      "$FLEET_COREPACK_VERSION" "$fallback_corepack_version" >&2
    exit 1
  fi
  corepack_cmd=(node "$corepack_js")
  printf '%s\n' "$corepack_prefix/node_modules/.bin" >> "$GITHUB_PATH"
fi

shim_dir="${RUNNER_TEMP}/pnpm-shims"
mkdir -p "$shim_dir"
if [[ "$activate_global_package_manager" == "true" ]]; then
  "${corepack_cmd[@]}" install --global "$FLEET_PACKAGE_MANAGER"
  "${corepack_cmd[@]}" enable --install-directory "$shim_dir" pnpm
else
  # Invoke the exact verified descriptor without mutating shared Corepack activation or the workspace.
  actual_pm_version="$("${corepack_cmd[@]}" "$FLEET_PACKAGE_MANAGER" --version)"
  if [[ "$actual_pm_version" != "$FLEET_PNPM_VERSION" ]]; then
    printf 'bootstrap-pnpm: corepack %s --version mismatch: expected %s, got %s\n' \
      "$FLEET_PACKAGE_MANAGER" "$FLEET_PNPM_VERSION" "$actual_pm_version" >&2
    exit 1
  fi
  shim_file="$(mktemp "$shim_dir/.pnpm.XXXXXXXX")"
  {
    printf '#!/usr/bin/env bash\nexec'
    printf ' %q' "${corepack_cmd[@]}" "$FLEET_PACKAGE_MANAGER"
    printf ' "$@"\n'
  } > "$shim_file"
  chmod 0755 "$shim_file"
  mv -f -- "$shim_file" "$shim_dir/pnpm"
fi
actual_shim_version="$("$shim_dir/pnpm" --version)"
if [[ "$actual_shim_version" != "$FLEET_PNPM_VERSION" ]]; then
  printf 'bootstrap-pnpm: pnpm shim --version mismatch: expected %s, got %s\n' \
    "$FLEET_PNPM_VERSION" "$actual_shim_version" >&2
  exit 1
fi

{
  printf 'COREPACK_HOME=%s\n' "$corepack_home"
  printf 'FLEET_PNPM_STORE_DIR=%s\n' "$store_dir"
  printf 'FLEET_PNPM_PHYSICAL_STORE_DIR=%s\n' "$physical_store_dir"
  printf 'PNPM_CONFIG_ENABLE_GLOBAL_VIRTUAL_STORE=%s\n' "$enable_gvs"
  printf 'PNPM_CONFIG_STORE_DIR=%s\n' "$store_dir"
} >> "$GITHUB_ENV"
printf '%s\n' "$shim_dir" >> "$GITHUB_PATH"
