// The data gate's Lambda entry: a function URL event (payload 2.0) -> gate.handle. Only events with
// requestContext.http are answered; anything else (an attended invoke, a stray event) returns undefined,
// so nothing but the function URL can reach the gate. The real dependencies (AWS SDK v3, provided by the
// Lambda runtime and left out of the bundle) are built here and only here. The catalog is injected by
// gate-main.mjs (the bundle entry), so this file stays importable in tests.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { dynamoDb } from "../../src/db.mjs";
import { fromUrlEvent, toUrlResult } from "../../src/http.mjs";
import { createGate } from "./gate.mjs";

const systemClock = { now: () => Math.floor(Date.now() / 1000) };
const INVOKE_TIMEOUT_MS = 4000;

/** The fetcher invoker: RequestResponse when waiting, Event (fire and forget) otherwise. */
export function fetcherInvoker({ client, functionName, timeoutMs = INVOKE_TIMEOUT_MS }) {
  return {
    async invokeFetcher(payload, { wait } = {}) {
      if (!functionName) throw new Error("no fetcher function");
      const cmd = new InvokeCommand({ FunctionName: functionName, InvocationType: wait ? "RequestResponse" : "Event", Payload: Buffer.from(JSON.stringify(payload)) });
      const r = await client.send(cmd, { abortSignal: AbortSignal.timeout(timeoutMs) });
      if (!wait || !r?.Payload) return undefined;
      try {
        return JSON.parse(Buffer.from(r.Payload).toString("utf8"));
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * The registry reader over an S3 client. The gate's role cannot list the bucket, so S3 answers 403 (AccessDenied) for a key
 * that is not there; that is "no such entry" here (the gate then answers 403 `data not enabled`), not an outage.
 */
export function registryReader(client) {
  return {
    async getObject(bucket, key) {
      let r;
      try {
        r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      } catch (err) {
        if (err?.name === "AccessDenied" || err?.$metadata?.httpStatusCode === 403) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
        throw err;
      }
      return Buffer.from(await r.Body.transformToByteArray());
    },
  };
}

function awsDeps(env) {
  const ssmClient = new SSMClient({});
  const s3Client = new S3Client({});
  return {
    db: dynamoDb({ client: DynamoDBDocumentClient.from(new DynamoDBClient({})), table: env.TABLE, clock: systemClock }),
    ssm: {
      async getParameter(name) {
        const r = await ssmClient.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
        const value = r.Parameter?.Value;
        if (typeof value !== "string") throw new Error("parameter has no value");
        return value;
      },
    },
    // Reads the registry only.
    s3: registryReader(s3Client),
    lambda: fetcherInvoker({ client: new LambdaClient({}), functionName: env.FETCHER_FUNCTION }),
    clock: systemClock,
    env,
  };
}

/** The request as the gate wants it: the platform's shape plus every query pair in order (duplicates kept). */
export function toGateRequest(event) {
  const req = fromUrlEvent(event);
  req.rawQuery = String(event.rawQueryString ?? ""); // what the edge keyed on: the gate refuses %, + and non-ASCII in it
  req.queryPairs = [...new URLSearchParams(req.rawQuery)];
  return req;
}

/** A Lambda handler over the gate makeGate() builds on first use. */
export function createGateHandler(makeGate) {
  let gate;
  return async function handler(event) {
    if (!event?.requestContext?.http) return undefined;
    gate ??= makeGate();
    return toUrlResult(await gate.handle(toGateRequest(event)));
  };
}

/** The handler for a catalog (gate-main.mjs passes the bundled one). */
export const makeHandler = (catalog) => createGateHandler(() => createGate({ catalog, ...awsDeps(process.env) }));
