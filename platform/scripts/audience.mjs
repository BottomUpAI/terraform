// Check an app's audience config and see what a refresh would read: counts only.
//
//   node platform/scripts/audience.mjs <config.json> <app>
//
// <config.json> is the working copy of APPS_CONFIG (never commit it; it names
// people's lists). It makes only public GET requests to the Bluesky AppView,
// with no token, reads nothing from AWS and writes nothing. It prints the number
// of people each source names, the union, how many are on his block list, and
// how many would be admitted: never a DID, a handle or a list address.
// Exit 0 when the audience parses and every source could be read; 1 when not;
// 2 for a usage error.
import { readFileSync } from "node:fs";
import { previewAudience, parseAudience } from "../src/audience.mjs";
import { publicAppView } from "../src/bsky.mjs";

const [file, app] = process.argv.slice(2);
if (!file || !app || process.argv.length > 4) {
  console.error("usage: node platform/scripts/audience.mjs <config.json> <app>");
  process.exit(2);
}
let config;
try {
  config = JSON.parse(readFileSync(file, "utf8"));
} catch {
  console.error("audience: the config file can't be read as JSON");
  process.exit(1);
}
const raw = config?.apps?.[app]?.audience;
const spec = parseAudience(raw);
if (!spec) {
  console.error(raw === undefined ? `audience: app ${app} has no audience` : "audience: the audience in the config is not valid (see platform/src/audience.mjs)");
  process.exit(1);
}
try {
  const r = await previewAudience(publicAppView(), spec);
  console.log(`sources: ${r.per_source.map((s) => `${s.kind} ${s.count}`).join(", ") || "none"}`);
  console.log(`union: ${r.union}`);
  console.log(`block list and deny_dids: ${r.denied}`);
  console.log(`admitted by the audience (not counting allowlist_dids): ${r.admitted}`);
  console.log(`max_add per source per refresh: ${spec.max_add}; a first refresh above that needs accept`);
} catch {
  console.error("audience: a source could not be read completely; nothing printed");
  process.exit(1);
}
