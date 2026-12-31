#!/usr/bin/env node
// Remove the shared pictures of one person from one app, when that person asks (the shared picture of a moot is
// painted from their public avatar; purge-app.mjs removes a whole app, DELETE /me a player's own). Run by hand, with
// AWS credentials that can scan and write the table and delete media/ in the apps bucket. The person's DID goes in
// the environment, never on the command line, and is never printed or stored:
//
//   TABLE=apps-platform BUCKET=apps.build.bitterbridge.net MOOT_DID=did:plc:... node platform/scripts/purge-shared.mjs <app>            (dry run)
//   TABLE=... BUCKET=... MOOT_DID=... node platform/scripts/purge-shared.mjs <app> --apply
//
// For <app> only, it deletes every shared image made from that DID (one per recipe and avatar they have had):
//   1. its shared item, so no run can take the picture any more
//   2. every player's own records of it (found from the players' side, scanned again after step 1): the media# item
//      that points at it, the job that made or took it, and the gen (reuse) item of that job
//   3. its object under media/<app>/shared/
// in that order: a record never points at a missing object. A run that stops after step 1 is finished by running it
// again, which finds the players' records by their pointer to the picture; only an object whose every record is gone
// is not found again (keep-pictures.mjs counts the objects no record names). It prints counts only. It refuses to --apply while
// one of the person's shared images is still being made (a job holds its claim for ten minutes at most): wait, run again.
//
// It does not stop a later run from painting the person again: any player of the app whose moot list holds
// them gets a new picture when they ask for one. A person who does not want that blocks the account their game
// signs in with (a block either way keeps a moot out of a player's list), or the app's owner takes the recipe off.
import { pathToFileURL } from "node:url";
import { sharedPk } from "../src/app.mjs";
import { NAME_RE } from "../src/config.mjs";
import { SHARED_SK_RE, sha16, sharedMediaKey } from "../src/media.mjs";
import { realClients } from "./clients.mjs";

/** -> { images, players, records, objects, pending }. */
export async function purgeShared({ db, s3, bucket, apply = false, print = console.log }, app, did) {
  if (typeof app !== "string" || !NAME_RE.test(app)) throw new Error("purge-shared: not an app name");
  if (typeof did !== "string" || !did.startsWith("did:") || did.length > 256) throw new Error("purge-shared: MOOT_DID is not a DID");
  if (!bucket) throw new Error("purge-shared: no bucket");
  const counts = { images: 0, players: 0, records: 0, objects: 0, pending: 0 };
  const who = sha16(did);
  const ofThem = (sk) => typeof sk === "string" && SHARED_SK_RE.exec(sk)?.[3] === who;
  const mine = (await db.query(sharedPk(app), { skPrefix: "shared#" })).filter((it) => ofThem(it.sk));
  counts.pending = mine.filter((it) => it.status === "pending").length;
  const sks = new Set(mine.map((it) => it.sk));

  // Every player's records of them, found from the players' side too, so a record whose shared item is already gone
  // (and so its object) is found as well: the media# item, the job, and the job's gen item.
  const scanRecords = async () => {
    const found = [];
    const pks = new Set();
    for (const it of await db.scan({ pkPrefix: `app#${app}/player#` })) {
      if (!it.sk.startsWith("media#") || !ofThem(it.shared)) continue;
      const id = it.sk.slice("media#".length);
      sks.add(it.shared);
      found.push([it.pk, it.sk]);
      const job = await db.get(it.pk, `job#${id}`);
      if (job) {
        found.push([it.pk, `job#${id}`]);
        if (typeof job.gen === "string" && (await db.get(it.pk, job.gen))?.job === id) found.push([it.pk, job.gen]);
      }
      pks.add(it.pk);
    }
    return { found, pks };
  };
  const first = await scanRecords();
  counts.players = first.pks.size;
  counts.records = first.found.length;
  counts.images = sks.size;
  counts.objects = sks.size;

  if (apply) {
    if (counts.pending > 0) throw new Error("a shared image of this person is being made: wait ten minutes and run again");
    // The shared items first, so no run can take a picture that is going; then every player's records (scanned
    // again, for any that landed meanwhile); the objects last, so no record points at a missing object.
    for (const sk of sks) await db.delete(sharedPk(app), sk);
    for (const [pk, sk] of (await scanRecords()).found) await db.delete(pk, sk);
    for (const sk of sks) await s3.deleteObject(bucket, sharedMediaKey(app, sk));
  }
  print(`${apply ? "PURGED" : "DRY RUN"} ${app}: ${counts.images} shared images (${counts.pending} still being made), held by ${counts.players} players in ${counts.records} records, ${counts.objects} objects`);
  return counts;
}

async function main() {
  const [app, flag, ...rest] = process.argv.slice(2);
  if (!app || rest.length || (flag !== undefined && flag !== "--apply")) {
    console.error("usage: MOOT_DID=did:... node platform/scripts/purge-shared.mjs <app> [--apply]   (TABLE and BUCKET in the environment)");
    process.exit(2);
  }
  const { db, s3, bucket } = await realClients();
  await purgeShared({ db, s3, bucket, apply: flag === "--apply" }, app, process.env.MOOT_DID);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // The name only (an AWS message can carry a key); this script's own errors say what to do.
    console.error(`purge-shared: ${err?.name === "Error" ? err.message : (err?.name ?? "error")}`);
    process.exit(1);
  });
}
