// A stand-in for a DynamoDBDocumentClient, for running the Db contract where
// dynamodb-local cannot run. It interprets just the expression forms db.mjs
// sends (comparisons, attribute_exists, attribute_not_exists, begins_with,
// AND/OR, parentheses, ADD and SET), and it pages Query and Scan results at
// 1 MB like DynamoDB does.
// It is NOT a DynamoDB: the dynamodb-local run is the real check.

const PAGE_BYTES = 1_000_000;

function tokenize(s) {
  return s.match(/[A-Za-z_][A-Za-z0-9_]*|[#:][A-Za-z0-9_]+|<=|>=|<>|[=<>(),]/g) ?? [];
}

// Evaluates a condition against `item` (or undefined when absent).
function evalCondition(expr, item, names, values) {
  const toks = tokenize(expr);
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];
  const attr = (t) => (t.startsWith("#") ? names[t] : t);
  const operand = () => {
    const t = next();
    if (t.startsWith(":")) return values[t];
    return item?.[attr(t)];
  };
  function primary() {
    const t = peek();
    if (t === "(") {
      next();
      const v = or();
      if (next() !== ")") throw new Error("bad expression: " + expr);
      return v;
    }
    if (t === "attribute_not_exists" || t === "attribute_exists") {
      next(); next();
      const a = attr(next()); next();
      return (item?.[a] === undefined) === (t === "attribute_not_exists");
    }
    if (t === "begins_with") {
      next(); next();
      const a = operand(); next();
      const p = operand(); next();
      return typeof a === "string" && a.startsWith(p);
    }
    const l = operand();
    const op = next();
    const r = operand();
    if (l === undefined || r === undefined) return false; // comparing a missing attribute is false
    return { "=": l === r, "<": l < r, "<=": l <= r, ">": l > r, ">=": l >= r, "<>": l !== r }[op];
  }
  function and() {
    let v = primary();
    while (peek() === "AND") { next(); const r = primary(); v = v && r; }
    return v;
  }
  function or() {
    let v = and();
    while (peek() === "OR") { next(); const r = and(); v = v || r; }
    return v;
  }
  const out = or();
  if (i !== toks.length) throw new Error("trailing tokens in: " + expr);
  return out;
}

function applyUpdate(expr, base, names, values) {
  const item = { ...base };
  const m = expr.match(/^(?:ADD (.+?))?(?:^| )?(?:SET (.+?))?(?:^| )?(?:REMOVE (.+))?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) throw new Error("unsupported update: " + expr);
  for (const part of m[1] ? m[1].split(", ") : []) {
    const [n, v] = part.split(" ");
    const f = names[n];
    item[f] = (item[f] ?? 0) + values[v];
  }
  for (const part of m[2] ? m[2].split(", ") : []) {
    const [n, , v] = part.split(" ");
    item[names[n]] = values[v];
  }
  for (const n of m[3] ? m[3].split(", ") : []) delete item[names[n]];
  return item;
}

function conditionalError(name = "ConditionalCheckFailedException") {
  const e = new Error(name);
  e.name = name;
  return e;
}

export function fakeDocClient() {
  const tables = new Map(); // table -> Map("pk\0sk" -> item)
  const tbl = (t) => tables.get(t) ?? tables.set(t, new Map()).get(t);
  const k = (pk, sk) => `${pk}\0${sk}`;

  return {
    async send(cmd) {
      const name = cmd.constructor.name;
      const inp = cmd.input;
      switch (name) {
        case "GetCommand": {
          const it = tbl(inp.TableName).get(k(inp.Key.pk, inp.Key.sk));
          return { Item: it ? structuredClone(it) : undefined };
        }
        case "PutCommand": {
          const t = tbl(inp.TableName);
          const cur = t.get(k(inp.Item.pk, inp.Item.sk));
          if (inp.ConditionExpression &&
              !evalCondition(inp.ConditionExpression, cur, inp.ExpressionAttributeNames ?? {}, inp.ExpressionAttributeValues ?? {})) {
            throw conditionalError();
          }
          t.set(k(inp.Item.pk, inp.Item.sk), structuredClone(inp.Item));
          return {};
        }
        case "DeleteCommand":
          tbl(inp.TableName).delete(k(inp.Key.pk, inp.Key.sk));
          return {};
        case "QueryCommand": {
          if (inp.Limit !== undefined && !(inp.Limit >= 1)) {
            throw conditionalError("ValidationException"); // DynamoDB: Limit must be >= 1
          }
          const names = inp.ExpressionAttributeNames ?? {};
          const values = inp.ExpressionAttributeValues ?? {};
          let rows = [...tbl(inp.TableName).values()]
            .filter((it) => evalCondition(inp.KeyConditionExpression, it, names, values))
            .sort((a, b) => Buffer.compare(Buffer.from(a.sk), Buffer.from(b.sk)));
          if (inp.ExclusiveStartKey) rows = rows.filter((it) => Buffer.compare(Buffer.from(it.sk), Buffer.from(inp.ExclusiveStartKey.sk)) > 0);
          const page = [];
          let bytes = 0;
          for (const it of rows) {
            if (inp.Limit !== undefined && page.length >= inp.Limit) break;
            const size = JSON.stringify(it).length;
            if (page.length > 0 && bytes + size > PAGE_BYTES) break;
            page.push(it);
            bytes += size;
          }
          const more = page.length < rows.length;
          const proj = inp.ProjectionExpression ? [...inp.ProjectionExpression.split(", ").map((n) => names[n] ?? n)] : null;
          const items = page.map((it) => structuredClone(proj ? Object.fromEntries(proj.map((f) => [f, it[f]])) : it));
          const last = page[page.length - 1];
          return { Items: items, LastEvaluatedKey: more ? { pk: last.pk, sk: last.sk } : undefined };
        }
        case "ScanCommand": {
          const names = inp.ExpressionAttributeNames ?? {};
          const values = inp.ExpressionAttributeValues ?? {};
          const id = (it) => `${it.pk}\0${it.sk}`;
          // Scan order is the table's own; any fixed order will do here.
          let rows = [...tbl(inp.TableName).values()].sort((a, b) => Buffer.compare(Buffer.from(id(a)), Buffer.from(id(b))));
          if (inp.ExclusiveStartKey) rows = rows.filter((it) => Buffer.compare(Buffer.from(id(it)), Buffer.from(id(inp.ExclusiveStartKey))) > 0);
          // The page is cut by what it reads, then filtered, as DynamoDB does.
          const page = [];
          let bytes = 0;
          for (const it of rows) {
            const size = JSON.stringify(it).length;
            if (page.length > 0 && bytes + size > PAGE_BYTES) break;
            page.push(it);
            bytes += size;
          }
          const more = page.length < rows.length;
          const items = page.filter((it) => !inp.FilterExpression || evalCondition(inp.FilterExpression, it, names, values)).map((it) => structuredClone(it));
          const last = page[page.length - 1];
          return { Items: items, LastEvaluatedKey: more ? { pk: last.pk, sk: last.sk } : undefined };
        }
        case "BatchWriteCommand": {
          for (const [table, reqs] of Object.entries(inp.RequestItems)) {
            if (reqs.length > 25) throw new Error("BatchWrite takes at most 25 requests");
            // Leave a few unprocessed once, to exercise the retry.
            const keep = reqs.length > 3 && !this.leftover ? reqs.slice(-2) : [];
            if (keep.length) this.leftover = true;
            for (const r of reqs.slice(0, reqs.length - keep.length)) tbl(table).delete(k(r.DeleteRequest.Key.pk, r.DeleteRequest.Key.sk));
            if (keep.length) return { UnprocessedItems: { [table]: keep } };
          }
          return { UnprocessedItems: {} };
        }
        case "TransactWriteCommand": {
          const staged = [];
          const failed = [];
          for (const { Update: u } of inp.TransactItems) {
            const names = u.ExpressionAttributeNames ?? {};
            const values = u.ExpressionAttributeValues ?? {};
            const cur = tbl(u.TableName).get(k(u.Key.pk, u.Key.sk));
            const ok = !u.ConditionExpression || evalCondition(u.ConditionExpression, cur, names, values);
            failed.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
            staged.push([u.TableName, applyUpdate(u.UpdateExpression, cur ?? { pk: u.Key.pk, sk: u.Key.sk }, names, values)]);
          }
          if (failed.some((f) => f.Code !== "None")) {
            const e = conditionalError("TransactionCanceledException");
            e.CancellationReasons = failed;
            throw e;
          }
          for (const [t, it] of staged) tbl(t).set(k(it.pk, it.sk), it);
          return {};
        }
        default:
          throw new Error("fake client: unsupported command " + name);
      }
    },
  };
}
