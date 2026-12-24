// Bundles src/handler.mjs into dist/handler.mjs, which Terraform zips for the
// apps-platform Lambda (apps.tf). The bundle is committed; CI rebuilds it and
// fails if it differs, so dist/ always matches src/.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

// The live data service (data/): two more small Lambdas, each its own bundle in its own directory so
// Terraform zips only that one (apps_data.tf). Both import the virtual module `catalog:data`, which is the
// reviewed list: every file in data/sources and data/lists, read here at build time and turned into a
// frozen catalog by data/src/catalog.mjs. Nothing at run time can add to it, and a new source is one new
// file there. The committed bundles are checked by CI like dist/handler.mjs.
const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "data");

const readJsonDir = (dir) => {
  const out = {};
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    out[f.slice(0, -".json".length)] = JSON.parse(readFileSync(join(dir, f), "utf8"));
  }
  return out;
};

const catalogPlugin = {
  name: "catalog-data",
  setup(b) {
    b.onResolve({ filter: /^catalog:data$/ }, () => ({ path: "catalog:data", namespace: "catalog-data" }));
    b.onLoad({ filter: /.*/, namespace: "catalog-data" }, () => {
      const sources = readJsonDir(join(dataDir, "sources"));
      const lists = readJsonDir(join(dataDir, "lists"));
      return {
        contents:
          `import { buildCatalog } from ${JSON.stringify(resolve(dataDir, "src/catalog.mjs"))};\n` +
          `export default buildCatalog({ sources: ${JSON.stringify(sources)}, lists: ${JSON.stringify(lists)} });\n`,
        loader: "js",
        resolveDir: dataDir,
      };
    });
  },
};

for (const [entry, outfile] of [
  ["data/src/gate-main.mjs", "data/dist/gate/index.mjs"],
  ["data/src/fetcher-main.mjs", "data/dist/fetcher/index.mjs"],
]) {
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    external: ["@aws-sdk/*"],
    plugins: [catalogPlugin],
    legalComments: "none",
    logLevel: "info",
  });
}
