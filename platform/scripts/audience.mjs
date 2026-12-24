// Check an app's audience config and see what a refresh would read: counts only.
//
//   node platform/scripts/audience.mjs <config.json> <app> [--files-dir <dir>]
//
// <config.json> is the working copy of APPS_CONFIG (never commit it; it names
// people's lists). It makes only public GET requests to the Bluesky AppView,
// with no token, reads nothing from AWS and writes nothing. It prints the number
// of people each source names, the union, how many are on his block list, and
// how many would be admitted: never a DID, a handle or a list address.
// An audience_files source is not read from AWS here: copy the file down yourself
// (aws s3 cp, attended) into <dir> as <app>.json and pass --files-dir <dir>; the same
// strict check the Lambda makes is run on it and its outcome printed (ok, stale, malformed,
// missing, too_big). Without --files-dir a file source prints "not_checked", counts 0, and
// is not an error.
// Exit 0 when the audience parses and every source could be read; 1 when not;
// 2 for a usage error.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILE_BYTES } from "../src/audience-file.mjs";
import { previewAudience, parseAudience } from "../src/audience.mjs";
import { publicAppView } from "../src/bsky.mjs";

const args = process.argv.slice(2);
let filesDir;
const di = args.indexOf("--files-dir");
if (di !== -1) {
  filesDir = args[di + 1];
  args.splice(di, 2);
}
const [file, app] = args;
if (!file || !app || args.length > 2 || (di !== -1 && !filesDir)) {
  console.error("usage: node platform/scripts/audience.mjs <config.json> <app> [--files-dir <dir>]");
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
const spec = parseAudience(raw, app);
if (!spec) {
  console.error(raw === undefined ? `audience: app ${app} has no audience` : "audience: the audience in the config is not valid (see platform/src/audience.mjs)");
  process.exit(1);
}
// The local copy of each named file, read with the Lambda's own size limit; one that is absent is "missing".
const files = {};
if (filesDir) {
  for (const s of spec.sources) {
    if (s.kind !== "file") continue;
    try {
      const path = join(filesDir, s.key.slice("audience/".length));
      if (statSync(path).size > MAX_FILE_BYTES) files[s.key] = Buffer.alloc(MAX_FILE_BYTES + 1);
      else files[s.key] = readFileSync(path);
    } catch {
      // not there: left out, and judged below as "missing"
    }
  }
}
try {
  const r = await previewAudience(publicAppView(), spec, { app, files: filesDir ? files : undefined });
  console.log(`sources: ${r.per_source.map((s) => `${s.kind} ${s.count}${s.outcome ? ` (${s.outcome})` : ""}`).join(", ") || "none"}`);
  console.log(`union: ${r.union}`);
  console.log(`block list and deny_dids: ${r.denied}`);
  console.log(`admitted by the audience (not counting allowlist_dids): ${r.admitted}`);
  console.log(`max_add per source per refresh: ${spec.max_add}; a first refresh above that needs accept`);
  if (r.per_source.some((x) => x.kind === "file" && x.outcome === "not_checked")) console.log("note: the file was not read (no --files-dir): its people are not in these numbers");
  const badFile = r.per_source.some((x) => x.kind === "file" && x.outcome !== undefined && !["ok", "not_checked"].includes(x.outcome));
  if (badFile) {
    console.error("audience: a file would be refused by the refresh (the last good list would stay)");
    process.exit(1);
  }
} catch {
  console.error("audience: a source could not be read completely; nothing printed");
  process.exit(1);
}
