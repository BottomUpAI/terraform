// Bundles src/handler.mjs into dist/handler.mjs, which Terraform zips for the
// apps-platform Lambda (apps.tf). The bundle is committed; CI rebuilds it and
// fails if it differs, so dist/ always matches src/.
import { build } from "esbuild";

await build({
  entryPoints: ["src/handler.mjs"],
  outfile: "dist/handler.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // The Lambda runtime provides the AWS SDK v3.
  external: ["@aws-sdk/*"],
  // Lets bundled CommonJS dependencies call require() from the ESM bundle.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  legalComments: "none",
  logLevel: "info",
});
