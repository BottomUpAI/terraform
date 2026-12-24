// The app platform's Lambda entry point. Three kinds of event arrive:
//   - function URL requests (payload 2.0) from CloudFront at /_platform/*
//     -> platform.handle
//   - { audience_refresh: {app?, accept?, expect_count?, expect_deny_add?, accept_unblock?} } events: the hourly schedule, or a person
//     (audience.mjs); never reachable from the function URL
//   - { worker: "<name>", ... } events the platform invokes itself with
//     (AI jobs) -> platform.work
// A function URL event always has requestContext.http and is never treated
// as a worker event, so no one on the internet can start a worker.
//
// The real dependencies (AWS SDK v3 clients, provided by the Lambda runtime
// and left out of the bundle) are built here and only here; everything else
// sees small adapters that tests replace with fakes (test/fakes.mjs).
import { randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createPlatform } from "./app.mjs";
import { MAX_FILE_DENIED } from "./audience.mjs";
import { atprotoHandles, atprotoOAuth } from "./auth.mjs";
import { publicAppView } from "./bsky.mjs";
import { publicRepos } from "./closeness.mjs";
import { dynamoDb } from "./db.mjs";
import { fromUrlEvent, toUrlResult } from "./http.mjs";
import { avatarReader } from "./media.mjs";
import { openaiApi } from "./openai.mjs";

export { createPlatform };

const systemClock = { now: () => Math.floor(Date.now() / 1000) };

function awsDeps(env) {
  const ssmClient = new SSMClient({});
  const s3Client = new S3Client({});
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const lambdaClient = new LambdaClient({});
  return {
    db: dynamoDb({ client: docClient, table: env.TABLE, clock: systemClock }),
    ssm: {
      async getParameter(name) {
        const r = await ssmClient.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
        const value = r.Parameter?.Value;
        if (typeof value !== "string") throw new Error("parameter has no value");
        return value;
      },
      // Only for the apps' signing keys (keys.mjs); the role can write /apps/keys/* and nothing else.
      // Without overwrite, an existing name throws ParameterAlreadyExists.
      async putParameter(name, value, { overwrite = false } = {}) {
        await ssmClient.send(new PutParameterCommand({ Name: name, Value: value, Type: "SecureString", Overwrite: overwrite }));
      },
    },
    s3: {
      async getObject(bucket, key) {
        const r = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await r.Body.transformToByteArray());
      },
      // An audience file (audience.mjs): at most maxBytes, checked against Content-Length first and again while
      // reading, so an object that is bigger (or lies about its size) is never held whole. A plain GET: the file is
      // a few KB to 2 MiB once an hour, and its ETag is not needed. Throws { reason: "too_big" } past the limit.
      async getObjectLimited(bucket, key, { maxBytes, signal }) {
        const tooBig = () => Object.assign(new Error("object too big"), { reason: "too_big" });
        const r = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
        if (typeof r.ContentLength === "number" && r.ContentLength > maxBytes) {
          r.Body?.destroy?.();
          throw tooBig();
        }
        const chunks = [];
        let n = 0;
        for await (const c of r.Body) {
          n += c.length;
          if (n > maxBytes) {
            r.Body.destroy?.();
            throw tooBig();
          }
          chunks.push(c);
        }
        return Buffer.concat(chunks);
      },
      async deleteObject(bucket, key) {
        await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      },
      // Every key under a prefix, all pages. The role can list media/ and nothing else (DELETE /me).
      async listObjects(bucket, prefix) {
        const keys = [];
        let token;
        do {
          const r = await s3Client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
          for (const o of r.Contents ?? []) if (typeof o.Key === "string") keys.push(o.Key);
          token = r.IsTruncated ? r.NextContinuationToken : undefined;
        } while (token);
        return keys;
      },
      // Generated media only (media.mjs); the role can write media/* and nothing else.
      async putObject(bucket, key, body, contentType) {
        await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
      },
      // A copy onto itself, which restarts the object's lifecycle clock. S3 allows
      // that only with a metadata change, so the content type is set again.
      async copyObject(bucket, key) {
        const source = `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
        await s3Client.send(new CopyObjectCommand({ Bucket: bucket, Key: key, CopySource: source, MetadataDirective: "REPLACE", ContentType: "image/png" }));
      },
    },
    // The public Bluesky AppView, no token (bsky.mjs).
    bsky: publicAppView(),
    // The player's own public records, no token (closeness.mjs): their DID
    // document (plc.directory or did:web) and listRecords on their PDS, through the SSRF guard.
    repos: publicRepos(),
    // Bluesky login (auth.mjs): the per-app OAuth client and handle resolution.
    oauth: atprotoOAuth(),
    handles: atprotoHandles(),
    // AI jobs run in their own invocation: the function invokes itself, async
    // (apps.tf lets the role invoke this function and no other).
    lambda: {
      async invokeSelf(payload) {
        const name = env.AWS_LAMBDA_FUNCTION_NAME;
        if (!name) throw new Error("no function name");
        await lambdaClient.send(new InvokeCommand({ FunctionName: name, InvocationType: "Event", Payload: Buffer.from(JSON.stringify(payload)) }));
      },
    },
    // OpenAI over fetch (openai.mjs), and moots' avatars from the Bluesky CDN (media.mjs).
    openai: openaiApi(),
    avatars: avatarReader(),
    clock: systemClock,
    random: (n) => randomBytes(n),
    env,
  };
}

/** A Lambda handler over the platform makePlatform() builds on first use. */
export function createHandler(makePlatform) {
  let platform;
  return async function handler(event) {
    platform ??= makePlatform();
    if (event?.requestContext?.http) return toUrlResult(await platform.handle(fromUrlEvent(event)));
    if (typeof event?.worker === "string") return void (await platform.work(event));
    // EventBridge's schedule (apps.tf) or an attended invoke; never from the function URL.
    if (event && typeof event.audience_refresh === "object" && event.audience_refresh !== null && !Array.isArray(event.audience_refresh)) {
      const { app, accept, expect_count: expectCount, expect_deny_add: expectDenyAdd, accept_unblock: unblock } = event.audience_refresh;
      return platform.audiences({
        ...(typeof app === "string" ? { app } : {}),
        accept: accept === true,
        ...(Number.isSafeInteger(expectCount) ? { expectCount } : {}),
        ...(Number.isSafeInteger(expectDenyAdd) && expectDenyAdd >= 0 && expectDenyAdd <= MAX_FILE_DENIED ? { expectDenyAdd } : {}),
        unblock: unblock === true,
      });
    }
  };
}

export const handler = createHandler(() => createPlatform(awsDeps(process.env)));
