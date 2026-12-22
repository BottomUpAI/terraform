// Bundles src/handler.mjs into dist/handler.mjs, which Terraform zips for the
// apps-platform Lambda (apps.tf). The bundle is committed; CI rebuilds it and
// fails if it differs, so dist/ always matches src/.
import { build } from "esbuild";

// @atproto-labs/fetch-node (under the OAuth client) imports undici 6, 7 and 8
// and uses the one matching the running Node's own undici for its SSRF guard.
// The Lambda runs nodejs22.x (undici 6), so 7 and 8 are swapped for a stub
// that refuses: about 2.5 MB less, and on another runtime the guard fails
// closed (no Agent, no login) instead of running unguarded.
const undiciSixOnly = {
  name: "undici-6-only",
  setup(b) {
    b.onResolve({ filter: /^undici_v[78]$/ }, (args) => ({ path: args.path, namespace: "undici-stub" }));
    b.onLoad({ filter: /.*/, namespace: "undici-stub" }, () => ({
      contents: 'export class Agent { constructor() { throw new Error("this bundle carries undici 6 only (nodejs22.x)"); } }',
      loader: "js",
    }));
  },
};

await build({
  entryPoints: ["src/handler.mjs"],
  outfile: "dist/handler.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // The Lambda runtime provides the AWS SDK v3.
  external: ["@aws-sdk/*"],
  plugins: [undiciSixOnly],
  // Lets bundled CommonJS dependencies call require() from the ESM bundle.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  legalComments: "none",
  logLevel: "info",
});
