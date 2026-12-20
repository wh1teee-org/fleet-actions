# `wh1teee-org/fleet-actions`

Reusable, public-safe, zero-lock CI composite actions, reusable workflows, and the `@wh1teee/fleet` shared toolchain package for Fleet vNext.

All toolchain versions are read directly from each consumer repository's native manifests (`.node-version`, `.bun-version`, `package.json`, `pnpm-workspace.yaml`) plus an optional thin `.fleet.json` for cache topology and canary overrides. Runner-specific cache paths are injected exclusively via standard `FLEET_*` environment variables on self-hosted runners.

## Composite Actions

Pin actions by full 40-character commit SHA in consumer workflows:

| Action | Purpose |
| --- | --- |
| `wh1teee-org/fleet-actions/setup-pnpm-toolchain@<sha>` | Sets up exact Node.js (`.node-version`), Corepack, and pnpm (`package.json` `devEngines.packageManager` / `packageManager`) |
| `wh1teee-org/fleet-actions/setup-pnpm-deps@<sha>` | Full toolchain setup + isolated job temp + canonical pnpm store mutex + frozen dependency install + optional Turbo cache |
| `wh1teee-org/fleet-actions/setup-bun@<sha>` | Resolves and activates exact Bun version (`.fleet.json` `overrides.bun` / `.bun-version` / `package.json`) with preinstalled binary reuse and SHA-256 verification |
| `wh1teee-org/fleet-actions/setup-turbo-cache@<sha>` | Configures local or signed remote Turbo cache from `.fleet.json` and runner environment/credentials |
| `wh1teee-org/fleet-actions/job-temp-cleanup@<sha>` | Node 24 post-job cleanup action for private managed-cache job temp directories |

## Runner Environment Variables (Self-Hosted Shared Cache)

Self-hosted runners inject cache topology through environment variables; GitHub-hosted runners automatically use ephemeral `${RUNNER_TEMP}` storage:

- `FLEET_CACHE_ROOT` — Managed cache filesystem root
- `FLEET_CI_TMP_ROOT` — Per-job private temp root (uid `0`, mode `3730`, group writable by runner cache group)
- `FLEET_COREPACK_HOME` — Shared Corepack home directory
- `FLEET_PNPM_STORE_DIR` — Active pnpm store path (or UID-mapped store view)
- `FLEET_PNPM_PHYSICAL_STORE_DIR` — Physical shared pnpm CAS store path
- `FLEET_PNPM_LOCK_SYSTEM_ROOT` — Shared canonical mutex lock directory
- `FLEET_PNPM_BOOTSTRAP` — Optional host store bootstrap helper executable
- `FLEET_CI_CACHE_GID` / `FLEET_CI_CACHE_ACL_VERIFIED` — Shared cache group and ACL attestation
- `FLEET_BUN_BIN` — Optional host preinstalled Bun binary path
- `FLEET_TURBO_API` / `FLEET_TURBO_LOCAL_ONLY` — Turbo remote cache endpoint or local-only mode

## `@wh1teee/fleet` Package

See [`packages/fleet/README.md`](packages/fleet/README.md) for shared Vitest, Knip, Oxlint, Oxfmt, and React Doctor configs plus the dynamic `fleet-verify` CLI.
