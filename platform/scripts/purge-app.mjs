#!/usr/bin/env node
// Purge one app's data: what `kill --purge` means. Run by hand, with AWS
// credentials that can scan and write the table and list and delete media/
// in the apps bucket (the Lambda's own role can't scan, so it can't run this):
//
//   TABLE=apps-platform BUCKET=apps.build.bitterbridge.net node platform/scripts/purge-app.mjs <name>
//
// It deletes, for <name> only:
//   - every player partition, app#<name>/player#<did> (store, account, moots,
//     hidden moots, posts, jobs, gens, motifs, media items, session pointers,
//     day meters)
//   - the app's shared partition, app#<name>/shared (the shared per-moot
//     image items; their objects are under media/<name>/shared/)
//   - every session whose app is <name> (session#<sha256(cookie)> / session)
//   - the OAuth client's in-flight items (oauth#state#* / app#<name>,
//     oauth#session#<name>#*)
//   - every object under media/<name>/ in the bucket (players' and shared)
// and prints the counts. It keeps registry/<name>.json (the deploy pipeline
// owns it; disable the app first, or it stays live), the app's signing key at
// /apps/keys/<name> in SSM, and the month's spend for the app
// (meter#month#<YYYY-MM> / app#<name>), so a purge never resets a budget.
// Disable the app (enabled: false) before purging, so nothing writes while it runs.
import { pathToFileURL } from "node:url";
import { sharedPk } from "../src/app.mjs";
import { NAME_RE } from "../src/config.mjs";

/**
 * Purge `name` with a Db (with scan) and an S3 adapter (listObjects, deleteObject).
 * Returns { partitions, items, shared, sessions, oauth, objects } (`shared`: shared image items).
 */
export async function purgeApp({ db, s3, bucket, print = console.log }, name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error("purge-app: not an app name");
  if (!bucket) throw new Error("purge-app: no bucket");
  const counts = { partitions: 0, items: 0, shared: 0, sessions: 0, oauth: 0, objects: 0 };

  const prefix = `media/${name}/`;
  for (const key of await s3.listObjects(bucket, prefix)) {
    if (!key.startsWith(prefix)) continue;
    await s3.deleteObject(bucket, key);
    counts.objects++;
  }

  const pks = new Set((await db.scan({ pkPrefix: `app#${name}/player#` })).map((it) => it.pk));
  for (const pk of pks) {
    counts.items += await db.deletePartition(pk);
    counts.partitions++;
  }
  counts.shared = await db.deletePartition(sharedPk(name));

  const oauth = [
    ...(await db.scan({ pkPrefix: "oauth#state#" })).filter((it) => it.sk === `app#${name}`),
    ...(await db.scan({ pkPrefix: `oauth#session#${name}#` })),
  ];
  for (const it of oauth) {
    await db.delete(it.pk, it.sk);
    counts.oauth++;
  }

  for (const it of await db.scan({ pkPrefix: "session#" })) {
    if (it.sk !== "session" || it.app !== name) continue;
    await db.delete(it.pk, it.sk);
    counts.sessions++;
  }

  print(`purged ${name}: ${counts.partitions} player partitions (${counts.items} items), ${counts.shared} shared images, ${counts.sessions} sessions, ${counts.oauth} oauth items, ${counts.objects} media objects`);
  return counts;
}

async function main() {
  const name = process.argv[2];
  if (process.argv.length !== 3 || typeof name !== "string" || !NAME_RE.test(name)) {
    console.error("usage: node platform/scripts/purge-app.mjs <name>   (TABLE and BUCKET in the environment)");
    process.exit(2);
  }
  const { TABLE: table, BUCKET: bucket } = process.env;
  if (!table || !bucket) {
    console.error("purge-app: set TABLE and BUCKET");
    process.exit(2);
  }
  // The real clients are built here and only here.
  const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
  const { DeleteObjectCommand, ListObjectsV2Command, S3Client } = await import("@aws-sdk/client-s3");
  const { dynamoDb } = await import("../src/db.mjs");
  const clock = { now: () => Math.floor(Date.now() / 1000) };
  const db = dynamoDb({ client: DynamoDBDocumentClient.from(new DynamoDBClient({})), table, clock });
  const s3Client = new S3Client({});
  const s3 = {
    async listObjects(b, prefix) {
      const keys = [];
      let token;
      do {
        const r = await s3Client.send(new ListObjectsV2Command({ Bucket: b, Prefix: prefix, ContinuationToken: token }));
        for (const o of r.Contents ?? []) if (typeof o.Key === "string") keys.push(o.Key);
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
    async deleteObject(b, key) {
      await s3Client.send(new DeleteObjectCommand({ Bucket: b, Key: key }));
    },
  };
  await purgeApp({ db, s3, bucket }, name);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`purge-app: ${err?.name ?? "error"}: ${err?.message ?? err}`);
    process.exit(1);
  });
}
