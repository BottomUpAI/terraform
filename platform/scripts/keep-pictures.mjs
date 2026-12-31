#!/usr/bin/env node
// One time: keep the pictures made before pictures were kept for good. Run by hand, by a person with AWS
// rights (scan and write the table; list, read and delete media/ in the apps bucket; read the bucket's
// lifecycle), AFTER the Terraform change that removes the bucket's 31-day rule is applied and the new
// Lambda is live (README, "Keeping pictures"):
//
//   TABLE=apps-platform BUCKET=apps.build.bitterbridge.net node platform/scripts/keep-pictures.mjs           (dry run)
//   TABLE=apps-platform BUCKET=apps.build.bitterbridge.net node platform/scripts/keep-pictures.mjs --apply   (writes)
//
// The older pictures' records still carry an expiry (31 days after the picture was made, the first on 22 January 2027). For every
// picture whose object is in the bucket, this takes `expires_at` off the picture's records: its media# item,
// its job, its gen (reuse) item, and its shared item. It never touches an item that has no picture, and it never
// writes a thing that is not there (a record a player erased meanwhile stays erased). Safe to run again: a second
// run finds nothing left. It prints counts only, never a key, an id, a DID or a handle.
//
// Order matters, and the script enforces half of it: with --apply it refuses while the bucket still has an
// enabled lifecycle rule that expires media/ objects (records kept, objects expiring = records pointing at nothing).
// Set LIFECYCLE_CHECKED=1 only if the bucket's lifecycle cannot be read by you and you have looked at it by hand.
import { pathToFileURL } from "node:url";
import { sharedPk } from "../src/app.mjs";
import { mediaKey, sharedMediaKey } from "../src/media.mjs";
import { realClients } from "./clients.mjs";

const PLAYER = /^app#([a-z0-9-]+)\/player#(.+)$/;
const SHARED = /^app#([a-z0-9-]+)\/shared$/;

/**
 * -> counts. `apply` false is a dry run: the same counts, nothing written.
 * Counts are of records that carry an expiry and would lose it (`pictures`, `jobs`, `gens`, `shared`), and:
 *   already   picture records that have no expiry (nothing to do)
 *   missing   pictures whose object is not in the bucket (left alone, they run out on their own)
 *   mismatch  media records whose key is not the key the platform derives for it (left alone; must be 0)
 *   objects   objects in the bucket, and `unreferenced` those no live record names
 *   gone      records erased between the scan and the write
 */
export async function keepPictures({ db, s3, bucket, apply = false, print = console.log, lifecycleChecked = false }) {
  if (!bucket) throw new Error("keep-pictures: no bucket");
  if (apply && !lifecycleChecked && (await s3.mediaExpires(bucket))) {
    throw new Error("the bucket still has a lifecycle rule that expires media/: apply the Terraform change first");
  }
  const counts = { pictures: 0, jobs: 0, gens: 0, shared: 0, already: 0, missing: 0, mismatch: 0, objects: 0, unreferenced: 0, gone: 0 };
  const objects = new Set(await s3.listObjects(bucket, "media/"));
  counts.objects = objects.size;
  const referenced = new Set();
  const items = await db.scan({ pkPrefix: "app#" });
  const at = new Map(items.map((it) => [`${it.pk}\0${it.sk}`, it]));
  const todo = new Map(); // "pk\0sk" -> the counter it belongs to
  const want = (it, kind) => {
    if (it.expires_at === undefined) counts.already++;
    else todo.set(`${it.pk}\0${it.sk}`, { it, kind });
  };

  for (const it of items) {
    const p = PLAYER.exec(it.pk);
    if (p && it.sk.startsWith("media#")) {
      const id = it.sk.slice("media#".length);
      const key = typeof it.shared === "string" ? sharedMediaKey(p[1], it.shared) : mediaKey(p[1], p[2], id);
      if (it.key !== key) { counts.mismatch++; continue; }
      referenced.add(key);
      if (!objects.has(key)) { counts.missing++; continue; }
      want(it, "pictures");
      const job = at.get(`${it.pk}\0job#${id}`);
      if (job?.status === "done") {
        want(job, "jobs");
        const gen = typeof job.gen === "string" ? at.get(`${it.pk}\0${job.gen}`) : null;
        if (gen?.job === id) want(gen, "gens");
      }
    } else if (SHARED.test(it.pk) && it.sk.startsWith("shared#") && it.status === "done") {
      if (typeof it.media_key === "string") referenced.add(it.media_key);
      if (it.media_key !== sharedMediaKey(SHARED.exec(it.pk)[1], it.sk)) counts.mismatch++;
      else if (!objects.has(it.media_key)) counts.missing++;
      else want(it, "shared");
    }
  }
  for (const key of objects) if (!referenced.has(key)) counts.unreferenced++;

  for (const { it, kind } of todo.values()) {
    if (apply && !(await db.addWithCaps([{ pk: it.pk, sk: it.sk, unset: ["expires_at"], exists: true }]))) {
      counts.gone++;
      continue;
    }
    counts[kind]++;
  }
  print(`${apply ? "APPLIED" : "DRY RUN"}: ${apply ? "expiry taken off" : "expiry would be taken off"} ${counts.pictures} pictures, ${counts.jobs} jobs, ${counts.gens} reuse items, ${counts.shared} shared items; ` +
    `${counts.already} records already kept, ${counts.missing} pictures without their object, ${counts.mismatch} keys that do not match, ` +
    `${counts.objects} objects in the bucket (${counts.unreferenced} named by no live record), ${counts.gone} erased meanwhile`);
  return counts;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--apply")) {
    console.error("usage: node platform/scripts/keep-pictures.mjs [--apply]   (TABLE and BUCKET in the environment)");
    process.exit(2);
  }
  const { db, s3, bucket } = await realClients();
  await keepPictures({ db, s3, bucket, apply: args.includes("--apply"), lifecycleChecked: process.env.LIFECYCLE_CHECKED === "1" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // The name only (an AWS message can carry a key); this script's own errors say what to do.
    console.error(`keep-pictures: ${err?.name === "Error" ? err.message : (err?.name ?? "error")}`);
    process.exit(1);
  });
}
