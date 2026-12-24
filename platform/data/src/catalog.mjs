// The catalog: the validated, frozen set of sources and lists. Built only from the files
// handed in (sources/*.json, lists/*.json), never from the environment, an event or a
// request, so "a source is added only by a reviewed change to the list" holds by construction.
// The two Lambda handlers get it from the bundler (virtual module catalog:data); everything
// else receives it by injection.
import { validateCatalog } from "./validate-source.mjs";

// A Map that refuses to change once built (Object.freeze does not stop Map.set).
const sealed = new WeakSet();
class FrozenMap extends Map {
  set(k, v) {
    if (sealed.has(this)) throw new TypeError("the catalog is read-only");
    return super.set(k, v);
  }
  delete() {
    throw new TypeError("the catalog is read-only");
  }
  clear() {
    throw new TypeError("the catalog is read-only");
  }
}

function deepFreeze(v) {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// {sources:{id:json}, lists:{name:json}} -> { sources: Map, lists: Map, ids: string[] }
// Throws one Error naming every problem and the file it is in. `fixtures` (optional) is the
// list of file names present in fixtures/, checked when given.
export function buildCatalog({ sources = {}, lists = {}, fixtures } = {}) {
  const r = validateCatalog({ sources, lists, fixtures });
  if (!r.ok) throw new Error(`live-data catalog is invalid:\n${r.problems.map((p) => `  ${p}`).join("\n")}`);
  const s = new FrozenMap();
  const l = new FrozenMap();
  for (const [k, v] of r.sources) s.set(k, deepFreeze(structuredClone(v)));
  for (const [k, v] of r.lists) l.set(k, deepFreeze(structuredClone(v)));
  sealed.add(s);
  sealed.add(l);
  return Object.freeze({ sources: s, lists: l, ids: Object.freeze([...s.keys()].sort()) });
}
