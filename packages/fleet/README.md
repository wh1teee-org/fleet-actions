# `@wh1teee/fleet`

Shared Fleet vNext toolchain configuration presets and dynamic zero-hardcode contract verifier (`fleet-verify`).

## Installation

Install directly from the immutable GitHub Release tarball (zero `.npmrc` auth, zero `trustPolicyExclude` / `minimumReleaseAgeExclude` entries, full `sha512` integrity lock in `pnpm-lock.yaml`):

```json
{
  "devDependencies": {
    "@wh1teee/fleet": "https://github.com/wh1teee-org/fleet-actions/releases/download/v2.0.0/wh1teee-fleet-2.0.0.tgz"
  }
}
```

## Shared Configs

- **Vitest**: `import { fleetVitestProfile, fleetUnitWorkers } from "@wh1teee/fleet/vitest";`
- **Knip**: `import { fleetKnipConfig } from "@wh1teee/fleet/knip";`
- **React Doctor**: `import { fleetReactDoctorConfig } from "@wh1teee/fleet/react-doctor";`
- **Oxlint**: `"extends": ["./node_modules/@wh1teee/fleet/configs/oxlint/fleet-oxlint-product.json"]` (or `fleet-oxlint-source.json` / `fleet-oxlint.json`)
- **Oxfmt**: `./node_modules/@wh1teee/fleet/configs/oxfmt/fleet-oxfmt.json`

## CLI

```bash
pnpm exec fleet-verify --mode all
pnpm exec fleet-verify --mode runtime
pnpm exec fleet-verify --mode contract --json
```
