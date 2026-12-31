// The real AWS clients for the hand-run scripts (keep-pictures.mjs, purge-shared.mjs). Built here and only
// here, so the scripts themselves run on the test fakes. Needs TABLE and BUCKET in the environment and AWS
// credentials that can scan and write the table and list, read and delete media/ in the apps bucket.
const covers = (prefix) => prefix === undefined || prefix === "" || "media/".startsWith(prefix) || prefix.startsWith("media/");

export async function realClients() {
  const { TABLE: table, BUCKET: bucket } = process.env;
  if (!table || !bucket) throw new Error("set TABLE and BUCKET");
  const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
  const { DeleteObjectCommand, GetBucketLifecycleConfigurationCommand, ListObjectsV2Command, S3Client } = await import("@aws-sdk/client-s3");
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
    // Whether an enabled lifecycle rule could still expire media/ objects (any prefix that reaches into media/, or none).
    // `covers` is a closure below.
    async mediaExpires(b) {
      try {
        const r = await s3Client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: b }));
        return (r.Rules ?? []).some((rule) => rule.Status === "Enabled" && rule.Expiration && covers(rule.Filter?.Prefix ?? rule.Prefix));
      } catch (err) {
        if (err?.name === "NoSuchLifecycleConfiguration") return false;
        throw err;
      }
    },
  };
  return { db, s3, bucket };
}
