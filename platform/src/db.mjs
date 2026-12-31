// The platform's data layer. Everything else in the platform talks to a Db,
// never to DynamoDB directly, so the same tests can run on memoryDb and on a
// real table (see test/db.contract.mjs).
//
// Items are plain objects with string `pk` and `sk` and an optional
// `expires_at` (epoch seconds). DynamoDB's TTL deletes lazily, up to 48 hours
// late, so every read hides an item whose `expires_at <= clock.now()`.
// `clock.now()` returns epoch seconds.
//
//   get(pk, sk)                      -> item | null
//   put(item, { ifAbsent })          -> true; false when ifAbsent and a live item exists
//   query(pk, { skPrefix, limit })   -> live items, sk ascending
//   delete(pk, sk)                   -> void
//   deletePartition(pk, { keep })    -> number of items removed (expired ones included);
//                                       an item whose sk `keep(sk)` is true is left alone
//   addWithCaps(ops)                 -> true, or false when any capped field would pass its cap
//                                       or an `exists` op's item is not there
//   scan({ pkPrefix })               -> live items whose pk starts with pkPrefix (any order)
//
// addWithCaps is all or nothing. Each op is
// { pk, sk, add?: { field: int }, caps?: { field: int }, set?: { field: value }, unset?: [field], exists? }
// with an add, a set or an unset (any of them). `unset` takes the fields away (a finished picture's
// record loses its `expires_at` this way, see media.mjs). A capped field passes when its value after
// the add is <= its cap, and a missing field counts as 0. Negative adds
// (settling a reserve) are allowed with or without caps. With `exists: true`
// the op applies only to an item that is stored, so it never makes one. It
// works on the stored item and does not look at `expires_at`: counters are
// keyed by day or month with a TTL well past that period, so a counter is
// never read after it expired. Two ops may not name the same item.
//
// scan reads the whole table, so only the purge script (scripts/purge-app.mjs)
// uses it; the Lambda's role can't.
import { log } from "./log.mjs";
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";

// Why a transaction can fail without having changed anything, and so may be tried again.
// DynamoDB cancels a transaction (TransactionCanceledException) whose items another
// transaction is writing at that instant (TransactionConflict), or that it has no
// capacity for (ThrottlingError, ProvisionedThroughputExceeded). A cancelled transaction
// applied nothing. The same holds for a request refused before it ran (the names below), but the
// SDK retries those itself first (3 tries), so in production they arrive with attempts > 1 and
// isBusy refuses them: in practice only the cancellations above reach the retry loop.
// A timeout, a 5xx or a dropped connection says nothing about whether it ran, so those are
// never retried here.
const RETRY_CANCEL_CODES = new Set(["TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"]);
const RETRY_REFUSED_NAMES = new Set(["ThrottlingException", "ProvisionedThroughputExceededException", "RequestLimitExceeded"]);
// Total tries (the first and the retries) and the longest wait: full jitter, 25 ms doubling, capped.
export const WRITE_ATTEMPTS = 6;
const BACKOFF_BASE_MS = 25;
const BACKOFF_CAP_MS = 400;

/**
 * True when `err` is a DynamoDB refusal that left nothing changed and is only about contention or capacity.
 * Only when the SDK made one attempt: it reuses the request (and its ClientRequestToken) for its own
 * retries, and an earlier attempt that timed out or got a 5xx may have been applied, so after
 * a second attempt a "throttled" or "cancelled" answer says nothing about the first. Such an error
 * is thrown, as it was before retries existed (`$metadata.attempts`; absent means one).
 */
export function isBusy(err) {
  if ((err?.$metadata?.attempts ?? 1) > 1) return false;
  if (RETRY_REFUSED_NAMES.has(err?.name)) return true;
  if (err?.name !== "TransactionCanceledException") return false;
  const codes = (err.CancellationReasons ?? []).map((r) => r?.Code).filter((c) => c && c !== "None");
  // Some item hit contention. Any other reason beside it (a ConditionalCheckFailed) is not
  // final either: the next try reads the items afresh. An unknown reason (a validation error,
  // a size limit) is never retried.
  return codes.some((c) => RETRY_CANCEL_CODES.has(c)) && codes.every((c) => RETRY_CANCEL_CODES.has(c) || c === "ConditionalCheckFailed");
}

const sleepMs = (ms) => new Promise((res) => setTimeout(res, ms));

const isLive = (item, now) => item.expires_at === undefined || item.expires_at > now;

function checkPrefix(p) {
  if (typeof p !== "string" || p === "") throw new TypeError("scan needs a non-empty pkPrefix");
}

function checkKey(pk, sk) {
  if (typeof pk !== "string" || pk === "" || typeof sk !== "string" || sk === "") {
    throw new TypeError("pk and sk must be non-empty strings");
  }
}

// DynamoDB rejects Limit < 1, so both implementations refuse it up front.
function checkLimit(limit) {
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 1)) {
    throw new TypeError("limit must be an integer of at least 1");
  }
}

// Shared by both implementations so they refuse the same bad input.
function checkOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) throw new TypeError("addWithCaps needs at least one op");
  if (ops.length > 100) throw new RangeError("addWithCaps takes at most 100 ops");
  const seen = new Set();
  for (const op of ops) {
    checkKey(op.pk, op.sk);
    const id = JSON.stringify([op.pk, op.sk]);
    if (seen.has(id)) throw new Error("addWithCaps: two ops on the same item");
    seen.add(id);
    const add = op.add ?? {};
    if (Object.keys(add).length === 0 && Object.keys(op.set ?? {}).length === 0 && (op.unset ?? []).length === 0) throw new TypeError("addWithCaps: each op needs an add, a set or an unset");
    for (const [f, v] of Object.entries(add)) {
      if (f === "pk" || f === "sk") throw new TypeError("addWithCaps: pk and sk cannot be added to");
      if (!Number.isSafeInteger(v)) throw new TypeError(`addWithCaps: add.${f} must be an integer`);
    }
    for (const [f, v] of Object.entries(op.caps ?? {})) {
      if (!(f in add)) throw new TypeError(`addWithCaps: cap on ${f} without an add`);
      if (!Number.isSafeInteger(v)) throw new TypeError(`addWithCaps: caps.${f} must be an integer`);
    }
    for (const f of Object.keys(op.set ?? {})) {
      if (f === "pk" || f === "sk" || f in add) throw new TypeError(`addWithCaps: cannot set ${f}`);
    }
    for (const f of op.unset ?? []) {
      if (f === "pk" || f === "sk" || f in add || f in (op.set ?? {})) throw new TypeError(`addWithCaps: cannot unset ${f}`);
    }
  }
}

/**
 * `sleep(ms)` and `random()` are for tests. `onRetry({ attempt })` defaults to one log line
 * (reason "store_busy", outcome "retried"): no key, no item, nothing a player wrote.
 */
export function dynamoDb({ client, table, clock, sleep = sleepMs, random = Math.random, onRetry }) {
  const now = () => clock.now();
  const noteRetry = onRetry ?? (() => log({ at: new Date(now() * 1000).toISOString(), call: "db write", outcome: "retried", reason: "store_busy" }));

  async function get(pk, sk) {
    checkKey(pk, sk);
    const r = await client.send(new GetCommand({ TableName: table, Key: { pk, sk }, ConsistentRead: true }));
    return r.Item && isLive(r.Item, now()) ? r.Item : null;
  }

  async function put(item, { ifAbsent = false } = {}) {
    checkKey(item?.pk, item?.sk);
    const input = { TableName: table, Item: item };
    if (ifAbsent) {
      // An expired item that TTL has not deleted yet counts as absent.
      input.ConditionExpression = "attribute_not_exists(pk) OR expires_at <= :now";
      input.ExpressionAttributeValues = { ":now": now() };
    }
    try {
      await client.send(new PutCommand(input));
      return true;
    } catch (e) {
      if (ifAbsent && e?.name === "ConditionalCheckFailedException") return false;
      throw e;
    }
  }

  async function query(pk, { skPrefix, limit } = {}) {
    checkKey(pk, "x");
    checkLimit(limit);
    const out = [];
    let start;
    do {
      const names = { "#pk": "pk" };
      const values = { ":pk": pk };
      let key = "#pk = :pk";
      if (skPrefix) {
        names["#sk"] = "sk";
        values[":p"] = skPrefix;
        key += " AND begins_with(#sk, :p)";
      }
      const input = {
        TableName: table,
        KeyConditionExpression: key,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConsistentRead: true,
        ExclusiveStartKey: start,
      };
      // Dead items are dropped below, so Limit only bounds the page size.
      if (limit !== undefined) input.Limit = limit - out.length;
      const r = await client.send(new QueryCommand(input));
      const t = now();
      for (const it of r.Items ?? []) if (isLive(it, t)) out.push(it);
      start = r.LastEvaluatedKey;
    } while (start && (limit === undefined || out.length < limit));
    return limit === undefined ? out : out.slice(0, limit);
  }

  async function del(pk, sk) {
    checkKey(pk, sk);
    await client.send(new DeleteCommand({ TableName: table, Key: { pk, sk } }));
  }

  async function deletePartition(pk, { keep } = {}) {
    checkKey(pk, "x");
    let count = 0;
    let start;
    do {
      const r = await client.send(new QueryCommand({
        TableName: table,
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk" },
        ExpressionAttributeValues: { ":pk": pk },
        ProjectionExpression: "#pk, #sk",
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }));
      start = r.LastEvaluatedKey;
      const keys = (r.Items ?? []).filter(({ sk }) => !keep?.(sk)).map(({ pk: p, sk }) => ({ pk: p, sk }));
      for (let i = 0; i < keys.length; i += 25) {
        let pending = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
        for (let attempt = 0; pending.length > 0; attempt++) {
          if (attempt >= 8) throw new Error("deletePartition: DynamoDB kept returning unprocessed deletes");
          if (attempt > 0) await new Promise((res) => setTimeout(res, 25 * 2 ** attempt));
          const b = await client.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
          pending = b.UnprocessedItems?.[table] ?? [];
        }
        count += Math.min(25, keys.length - i);
      }
    } while (start);
    return count;
  }

  async function addWithCaps(ops) {
    checkOps(ops);
    const items = [];
    for (const op of ops) {
      const names = {};
      const values = {};
      const adds = [];
      const sets = [];
      const removes = [];
      const conds = [];
      let n = 0;
      for (const [f, v] of Object.entries(op.add ?? {})) {
        const i = n++;
        names[`#a${i}`] = f;
        values[`:a${i}`] = v;
        adds.push(`#a${i} :a${i}`);
        const cap = op.caps?.[f];
        if (cap !== undefined) {
          values[`:c${i}`] = cap - v;
          // A missing field counts as 0, which passes only when the add itself fits.
          conds.push(v <= cap ? `(attribute_not_exists(#a${i}) OR #a${i} <= :c${i})` : `#a${i} <= :c${i}`);
        }
      }
      for (const [f, v] of Object.entries(op.set ?? {})) {
        const i = n++;
        names[`#s${i}`] = f;
        values[`:s${i}`] = v;
        sets.push(`#s${i} = :s${i}`);
      }
      for (const f of op.unset ?? []) {
        const i = n++;
        names[`#r${i}`] = f;
        removes.push(`#r${i}`);
      }
      if (op.exists === true) {
        names["#pk"] = "pk";
        conds.unshift("attribute_exists(#pk)");
      }
      const update = { TableName: table, Key: { pk: op.pk, sk: op.sk }, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
      // DynamoDB refuses an empty ExpressionAttributeValues (an op that only unsets).
      if (Object.keys(values).length === 0) delete update.ExpressionAttributeValues;
      update.UpdateExpression = [adds.length ? `ADD ${adds.join(", ")}` : "", sets.length ? `SET ${sets.join(", ")}` : "", removes.length ? `REMOVE ${removes.join(", ")}` : ""].filter(Boolean).join(" ");
      if (conds.length) update.ConditionExpression = conds.join(" AND ");
      items.push({ Update: update });
    }
    // Each pass is one whole transaction: it applies every op or none, and a pass that
    // is retried was cancelled, so it changed nothing. Every pass checks the caps against
    // what is stored then, so a retry can neither count twice nor pass a cap.
    for (let attempt = 1; ; attempt++) {
      try {
        await client.send(new TransactWriteCommand({ TransactItems: items }));
        return true;
      } catch (e) {
        if (e?.name === "TransactionCanceledException") {
          const codes = (e.CancellationReasons ?? []).map((r) => r.Code).filter((c) => c && c !== "None");
          if (codes.length > 0 && codes.every((c) => c === "ConditionalCheckFailed")) return false;
        }
        if (!isBusy(e)) throw e;
        if (attempt >= WRITE_ATTEMPTS) throw e;
        noteRetry({ attempt });
        await sleep(Math.floor(random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt)));
      }
    }
  }

  async function scan({ pkPrefix } = {}) {
    checkPrefix(pkPrefix);
    const out = [];
    let start;
    do {
      const r = await client.send(new ScanCommand({
        TableName: table,
        FilterExpression: "begins_with(#pk, :p)",
        ExpressionAttributeNames: { "#pk": "pk" },
        ExpressionAttributeValues: { ":p": pkPrefix },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }));
      const t = now();
      for (const it of r.Items ?? []) if (isLive(it, t)) out.push(it);
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  return { get, put, query, delete: del, deletePartition, addWithCaps, scan };
}

export function memoryDb({ clock }) {
  const parts = new Map(); // pk -> Map(sk -> item)
  const now = () => clock.now();
  const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const copy = (x) => structuredClone(x);

  async function get(pk, sk) {
    checkKey(pk, sk);
    const it = parts.get(pk)?.get(sk);
    return it && isLive(it, now()) ? copy(it) : null;
  }

  async function put(item, { ifAbsent = false } = {}) {
    checkKey(item?.pk, item?.sk);
    const part = parts.get(item.pk) ?? new Map();
    const cur = part.get(item.sk);
    if (ifAbsent && cur && isLive(cur, now())) return false;
    part.set(item.sk, copy(item));
    parts.set(item.pk, part);
    return true;
  }

  async function query(pk, { skPrefix, limit } = {}) {
    checkKey(pk, "x");
    checkLimit(limit);
    const t = now();
    const out = [...(parts.get(pk)?.values() ?? [])]
      .filter((it) => isLive(it, t) && (!skPrefix || it.sk.startsWith(skPrefix)))
      .sort((a, b) => byBytes(a.sk, b.sk))
      .map(copy);
    return limit === undefined ? out : out.slice(0, limit);
  }

  async function del(pk, sk) {
    checkKey(pk, sk);
    parts.get(pk)?.delete(sk);
  }

  async function deletePartition(pk, { keep } = {}) {
    checkKey(pk, "x");
    const part = parts.get(pk);
    if (!part) return 0;
    let n = 0;
    for (const sk of [...part.keys()]) {
      if (keep?.(sk)) continue;
      part.delete(sk);
      n++;
    }
    if (part.size === 0) parts.delete(pk);
    return n;
  }

  async function addWithCaps(ops) {
    checkOps(ops);
    for (const op of ops) {
      const cur = parts.get(op.pk)?.get(op.sk);
      if (op.exists === true && !cur) return false;
      for (const [f, cap] of Object.entries(op.caps ?? {})) {
        if ((cur?.[f] ?? 0) + op.add[f] > cap) return false;
      }
    }
    for (const op of ops) {
      const part = parts.get(op.pk) ?? new Map();
      const next = { ...(part.get(op.sk) ?? { pk: op.pk, sk: op.sk }), ...copy(op.set ?? {}) };
      for (const [f, v] of Object.entries(op.add ?? {})) next[f] = (next[f] ?? 0) + v;
      for (const f of op.unset ?? []) delete next[f];
      part.set(op.sk, next);
      parts.set(op.pk, part);
    }
    return true;
  }

  async function scan({ pkPrefix } = {}) {
    checkPrefix(pkPrefix);
    const t = now();
    const out = [];
    for (const [pk, part] of parts) {
      if (!pk.startsWith(pkPrefix)) continue;
      for (const it of part.values()) if (isLive(it, t)) out.push(copy(it));
    }
    return out;
  }

  return { get, put, query, delete: del, deletePartition, addWithCaps, scan };
}
