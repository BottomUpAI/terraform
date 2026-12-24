// Shared fixtures for the gate's tests: a mini catalog, a world of fakes on virtual time, and a lambda fake.
import { memoryDb } from "../../src/db.mjs";
import { BUCKET, ENV, ORIGIN_SECRET, fakeS3, fakeSsm } from "../../test/fakes.mjs";
import { createGate } from "../src/gate.mjs";
import { rowPk, rowSk } from "../src/cachedb.mjs";
import { buildCatalogForTests } from "./c-catalog.mjs";

export { BUCKET, ENV, ORIGIN_SECRET };
export const T0_MS = 1_800_000_000_000;
export const APP = "tide-clock";
export const ENV_GATE = { ...ENV, FETCHER_FUNCTION: "fetcher" };

export const manifestOf = (uses) => Buffer.from(JSON.stringify({ platform: 1, title: "Test", uses }));

export function world({ config, manifests, lambda, limiter = { take: () => true }, catalog = buildCatalogForTests(), gateOpts = {} } = {}) {
  const vt = { ms: T0_MS };
  const clock = { now: () => Math.floor(vt.ms / 1000) };
  const nowMs = () => vt.ms;
  // A sleep that lets other work run, then moves virtual time: nothing waits for real.
  // `sleeps` totals what every request slept: each sleeping request holds one of the gate's slots that long.
  const sleeps = { calls: 0, ms: 0, poll: 0 }; // poll: the 250 ms poll steps only (the other sleeps are deadline timers)
  const sleep = async (ms) => {
    sleeps.calls++;
    sleeps.ms += ms;
    if (ms <= 250) sleeps.poll += ms;
    await new Promise((r) => setImmediate(r));
    vt.ms += ms;
  };
  const inner = memoryDb({ clock });
  const writes = [];
  const db = {
    ...inner,
    put: (item, o) => (writes.push(["put", item.pk, item.sk]), inner.put(item, o)),
    addWithCaps: (ops) => (writes.push(["add", ops[0].pk, ops[0].sk]), inner.addWithCaps(ops)),
    delete: (pk, sk) => (writes.push(["delete", pk, sk]), inner.delete(pk, sk)),
  };
  const cfg = config ?? { platform_enabled: true, apps: {}, data_apps: [APP] };
  const reads = [];
  const ssm = fakeSsm({ [ENV.CONFIG_PARAM]: JSON.stringify(cfg), [ENV.ORIGIN_SECRET_PARAM]: ORIGIN_SECRET });
  const rawGet = ssm.getParameter;
  ssm.getParameter = (n) => (reads.push(n), rawGet(n));
  const objects = {};
  for (const [app, uses] of Object.entries(manifests ?? { [APP]: ["data.quakes", "data.space-kp"] })) objects[`${BUCKET}/registry/${app}.json`] = manifestOf(uses);
  const s3 = fakeS3(objects);
  const invokes = [];
  const lam = {
    invokeFetcher: lambda ? (p, o) => (invokes.push({ ...p.data_fetch, wait: o.wait }), lambda(p.data_fetch, o)) : async (p, o) => void invokes.push({ ...p.data_fetch, wait: o.wait }),
  };
  const gate = createGate({ catalog, db, ssm, s3, lambda: lam, clock, env: ENV_GATE, limiter, sleep, nowMs, ...gateOpts });
  const w = { vt, sleeps, clock, db, ssm, s3, invokes, writes, reads, gate, catalog, ssmConfig: (c) => (ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(c)) };
  w.setRow = (r) => setRow(w, r);
  return w;
}

// r: { source, canonical, age (s before now), data (object or raw string), member_at }
export function setRow(w, { source = "quakes", canonical = "min=2.5&window=day", age = 10, data = { events: [] }, member_at, raw } = {}) {
  const fetched_at = w.clock.now() - age;
  return w.db.put({ pk: rowPk(source), sk: rowSk(canonical), data: raw ?? JSON.stringify(data), fetched_at, expires_at: fetched_at + 100000, ...(member_at ? { member_at } : {}) });
}

export function req({ method = "GET", source = "quakes", query = "", headers = {}, path, rawQuery } = {}) {
  const pairs = [...new URLSearchParams(query)];
  const q = Object.create(null);
  for (const [k, v] of pairs) if (!(k in q)) q[k] = v;
  return {
    method,
    path: path ?? `/_platform/v1/data/${source}`,
    query: q,
    queryPairs: pairs,
    rawQuery: rawQuery ?? query,
    headers: { "x-origin-verify": ORIGIN_SECRET, "x-akmon-app": APP, ...headers },
    cookies: {},
    body: Buffer.alloc(0),
    ip: "192.0.2.1",
  };
}

export const bodyOf = (res) => JSON.parse(res.body);
