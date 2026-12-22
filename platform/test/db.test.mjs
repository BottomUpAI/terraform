import { runContract } from "./db.contract.mjs";
import { memoryDb, dynamoDb } from "../src/db.mjs";
import { fakeDocClient } from "./fake-doc-client.mjs";

runContract("memoryDb", async ({ clock }) => memoryDb({ clock }));

// dynamoDb against a stand-in client that evaluates the same expressions in
// memory. It proves the commands are well formed for the contract; it is not
// a DynamoDB. The run against dynamodb-local below is the real check.
runContract("dynamoDb (stand-in client)", async ({ clock }) =>
  dynamoDb({ client: fakeDocClient(), table: "t", clock }),
);

if (process.env.DDB_ENDPOINT) {
  const { DynamoDBClient, CreateTableCommand } = await import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
  const raw = new DynamoDBClient({
    endpoint: process.env.DDB_ENDPOINT,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  const client = DynamoDBDocumentClient.from(raw);
  let n = 0;
  runContract("dynamoDb (dynamodb-local)", async ({ clock }) => {
    // A fresh table per Db, with the same keys as apps.tf.
    const table = `contract-${process.pid}-${Date.now()}-${n++}`;
    await raw.send(new CreateTableCommand({
      TableName: table,
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
      AttributeDefinitions: [
        { AttributeName: "pk", AttributeType: "S" },
        { AttributeName: "sk", AttributeType: "S" },
      ],
    }));
    return dynamoDb({ client, table, clock });
  });
}
