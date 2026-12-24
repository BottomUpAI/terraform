// The fetcher bundle's entry (build.mjs bundles this file to dist/fetcher/index.mjs).
// The only place real dependencies are built: the cache table, the guarded
// fetch and the reviewed catalog (esbuild's virtual module `catalog:data`).
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import catalog from "catalog:data";
import { dynamoDb } from "../../src/db.mjs";
import { createFetcher } from "./fetcher.mjs";
import { createFetcherHandler } from "./fetcher-handler.mjs";
import { createSafeFetch } from "./safefetch.mjs";

const systemClock = { now: () => Math.floor(Date.now() / 1000) };

export const handler = createFetcherHandler({
  makeFetcher: () =>
    createFetcher({
      catalog,
      db: dynamoDb({ client: DynamoDBDocumentClient.from(new DynamoDBClient({})), table: process.env.TABLE, clock: systemClock }),
      clock: systemClock,
      safeFetch: createSafeFetch(), // no test options: the real resolver and the real network
    }),
});
