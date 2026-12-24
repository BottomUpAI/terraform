// Reads platform/data/{sources,lists,fixtures} from a directory: for tests and CI. The
// handlers never use this (the bundler inlines the same files at build time). It reads
// exactly three sub-directories of the directory it is given and nothing else.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildCatalog } from "./catalog.mjs";
import { validateCatalog } from "./validate-source.mjs";

const MAX_FILE_BYTES = 64 * 1024;

function readJsonDir(dir, sub, problems) {
  const out = {};
  let names = [];
  try {
    names = readdirSync(join(dir, sub)).sort();
  } catch {
    problems.push(`${sub}/: cannot read the directory`);
  }
  for (const n of names) {
    if (!n.endsWith(".json")) {
      problems.push(`${sub}/${n}: only .json files belong here`);
      continue;
    }
    try {
      const raw = readFileSync(join(dir, sub, n));
      if (raw.length > MAX_FILE_BYTES) throw new Error("over 64 KB");
      out[n.slice(0, -".json".length)] = JSON.parse(raw.toString("utf8"));
    } catch (e) {
      problems.push(`${sub}/${n}: not readable JSON (${e instanceof SyntaxError ? "syntax error" : e.message})`);
    }
  }
  return out;
}

// -> { ok, problems, sources, lists, fixtures } (nothing thrown for bad content)
export function readCatalogFiles(dir) {
  const problems = [];
  const sources = readJsonDir(dir, "sources", problems);
  const lists = readJsonDir(dir, "lists", problems);
  let fixtures = [];
  try {
    fixtures = readdirSync(join(dir, "fixtures"));
  } catch {
    problems.push("fixtures/: cannot read the directory");
  }
  const r = validateCatalog({ sources, lists, fixtures });
  problems.push(...r.problems);
  return { ok: problems.length === 0, problems, sources, lists, fixtures };
}

// dir = the platform/data directory (or a copy of its layout). Throws if anything is wrong,
// naming each file.
export function loadCatalogFromDisk(dir) {
  const r = readCatalogFiles(dir);
  if (!r.ok) throw new Error(`live-data catalog is invalid:\n${r.problems.map((p) => `  ${p}`).join("\n")}`);
  return buildCatalog({ sources: r.sources, lists: r.lists, fixtures: r.fixtures });
}
