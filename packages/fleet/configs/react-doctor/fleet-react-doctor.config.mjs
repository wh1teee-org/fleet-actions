// React Doctor stays focused on React/code diagnostics. Dependency trust and
// normal lint pipelines remain separated so checks are never duplicated.
export const fleetReactDoctorConfig = Object.freeze({
  adoptExistingLintConfig: false,
  blocking: "none",
  noScore: true,
  share: false,
  supplyChain: {
    enabled: false,
  },
  ignore: {
    files: [
      "**/.expo/**",
      "**/.next/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/dist/**",
      "**/node_modules/**",
    ],
  },
});
