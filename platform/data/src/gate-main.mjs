// The bundle entry of the data gate: the catalog is the virtual module `catalog:data` that
// platform/build.mjs's esbuild plugin builds from data/sources and data/lists. No logic here.
import catalog from "catalog:data";
import { makeHandler } from "./gate-handler.mjs";

export const handler = makeHandler(catalog);
