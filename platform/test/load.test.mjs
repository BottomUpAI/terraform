// Load test: 30 players sign in over a short time and make AI images, against
// the real platform (createPlatform + createHandler, the in-memory Db) and
// fakes for everything outside it (see load-fakes.mjs): a Lambda with a
// concurrency limit, the AppView with its per-IP rate limit, OpenAI with
// image latency and failures, OAuth, handles, PDS and avatars.
//
// Time is virtual (a discrete-event simulator, no scale factor): the numbers
// in the report are real, unscaled seconds, and the whole file runs in a few
// seconds of wall time. The platform's clock is the simulator's.
//
//   cd platform && node --test test/load.test.mjs
//
// The report table goes to stderr (LOAD_REPORT=0 hides it). Seeds are fixed.
//
// What a player does (the "page"): login -> (think 6-20 s at Bluesky) ->
// callback -> /me -> /bsky/moots -> 8 runs of the shared "creature" recipe on 8
// of their moots, one job at a time (the platform allows one running job per
// player) -> 1 run of the non-shared "room" image recipe. Each run is polled
// every ~3 s until the job is done or failed; a done job's image is fetched. A
// Lambda 429 is retried after 2-6 s; a failed login restarts after 3-10 s; a
// failed job is re-run (up to 4 attempts). A player who cannot sign in within
// 10 minutes of the first click gives up ("stuck").
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../src/handler.mjs";
import { playerPk } from "../src/app.mjs";
import { ENV, ORIGIN_SECRET, APP, SAME_SITE, request, testConfig, testPlatform } from "./fakes.mjs";
import { FakeAppView, FakeLambda, Sim, buildWorld, fakeAvatars, fakeOAuth, fakeOpenAI, fakeRepos, percentile, rng, sum } from "./load-fakes.mjs";

// --- the scenario's knobs ----------------------------------------------------------

const PLAYERS = 30;
const MOOTS_EACH = 50;
const CREATURES_EACH = 8;
const LOGIN_PATIENCE_S = 600;
const JOB_ATTEMPTS = 4;
const POLL_S = [2.5, 3.5];
const APP_MONTH_CAP_USD = 100; // apps.tf: the most the config may set
const PLAYER_DAY_CAP_USD = 5;
const NAIVE_IMAGES = PLAYERS * (CREATURES_EACH + 1);

const MANIFEST = {
  platform: 1,
  title: "Night Shift",
  uses: ["auth", "bsky.moots", "bsky.posts", "ai", "store"],
  recipes: {
    creature: { kind: "image", input: "moot", size: "1024x1024", template: "A night-vision camera still of a creature shaped by {{moot.motifs}}.", shared: true },
    lore: { kind: "text", input: "moot", max_tokens: 200, template: "Write two lines about the creature of {{moot.display_name}}." },
    room: { kind: "image", input: "player.posts", size: "1536x1024", template: "An observation room built from these themes: {{posts.themes}}." },
  },
  store_version: 1,
  store_since: 1,
};

const LOGIN = "/_platform/v1/auth/login";
const CALLBACK = "/_platform/v1/auth/callback";
const SESSION = "__Host-akmon_session";
const LOGIN_COOKIE = "__Host-akmon_login";

// --- the page -------------------------------------------------------------------------

function newStats() {
  return {};
}
function tally(stats, kind, res) {
  const s = (stats[kind] ??= { attempts: 0, ok: 0, lambda429: 0, platform429: 0, other: {} });
  s.attempts++;
  if (res.throttled) s.lambda429++;
  else if (res.status === 429) s.platform429++;
  else if (res.status < 300 || res.status === 302) s.ok++;
  else s.other[res.status] = (s.other[res.status] ?? 0) + 1;
}

function cookieValue(res, name) {
  for (const c of res.cookies ?? []) {
    if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(";")[0];
  }
  return null;
}

async function playPlayer(env, p, startAt, rec) {
  const { sim, lambda, stats, r } = env;
  const ip = env.sharedIp ?? p.ip;
  async function call(kind, method, path, { query, cookies = {}, body } = {}) {
    const headers = { "x-origin-verify": ORIGIN_SECRET, "x-akmon-app": APP, "cloudfront-viewer-address": `${ip}:50000`, ...(method === "GET" ? {} : SAME_SITE) };
    const event = {
      rawPath: path,
      rawQueryString: new URLSearchParams(query ?? {}).toString(),
      headers,
      cookies: Object.entries(cookies).map(([k, v]) => `${k}=${v}`),
      body: body === undefined ? "" : JSON.stringify(body),
      isBase64Encoded: false,
      requestContext: { http: { method } },
    };
    const raw = await lambda.invokeUrl(event);
    let json = null;
    try {
      json = raw.isBase64Encoded ? null : JSON.parse(raw.body);
    } catch {
      /* a redirect has no body */
    }
    const res = { status: raw.statusCode, headers: raw.headers, cookies: raw.cookies, json, throttled: raw.throttled === true };
    tally(stats, kind, res);
    return res;
  }
  // A GET that is retried while the function URL throttles it.
  async function getRetry(kind, path, cookies, patienceS = 300) {
    const t0 = sim.t;
    for (;;) {
      const res = await call(kind, "GET", path, { cookies });
      if (!res.throttled && res.status !== 503) return res;
      if (sim.t - t0 > patienceS) return res;
      await sim.sleep(r.between(2, 6));
    }
  }

  await sim.sleep(startAt);
  rec.startedAt = sim.t;
  rec.loginTries = 0;
  rec.callbackS = [];
  let session = null;
  while (!session) {
    if (sim.t - rec.startedAt > LOGIN_PATIENCE_S) {
      rec.stuck = "login";
      rec.finishedAt = sim.t;
      return;
    }
    rec.loginTries++;
    const l = await call("login", "GET", LOGIN, { query: { handle: p.handle } });
    if (l.status !== 302) {
      await sim.sleep(r.between(3, 10));
      continue;
    }
    const nonce = cookieValue(l, LOGIN_COOKIE);
    const state = new URL(l.headers.location).searchParams.get("state");
    await sim.sleep(r.between(6, 20)); // the player at the Bluesky screen
    for (let k = 0; k < 5 && !session; k++) {
      const t = sim.t;
      const cb = await call("callback", "GET", CALLBACK, { query: { code: "fake-code", state }, cookies: { [LOGIN_COOKIE]: nonce } });
      if (cb.throttled) {
        // The browser got a 429 page; reloading the same callback URL works, nothing ran.
        rec.callbackRetries = (rec.callbackRetries ?? 0) + 1;
        await sim.sleep(r.between(2, 6));
        continue;
      }
      rec.callbackS.push(sim.t - t);
      if (cb.status === 302) session = cookieValue(cb, SESSION);
      else rec.failedCallbacks = (rec.failedCallbacks ?? 0) + 1;
      break;
    }
    if (!session) await sim.sleep(r.between(3, 10));
  }
  rec.loginS = sim.t - rec.startedAt;
  const jar = { [SESSION]: session };

  const me = await getRetry("me", "/_platform/v1/me", jar);
  const moots = await getRetry("moots", "/_platform/v1/bsky/moots", jar);
  if (me.status !== 200 || moots.status !== 200 || !Array.isArray(moots.json)) {
    rec.stuck = "after-login";
    rec.finishedAt = sim.t;
    return;
  }
  const picks = r.shuffle(moots.json).slice(0, CREATURES_EACH);
  const photo = (m) => ({ recipe: "creature", ref: m.ref });
  const lore = (m) => ({ recipe: "lore", ref: m.ref });
  // The page of the original load test: one job at a time, creatures then a room image. `pagePar` and `order`
  // (set by the scenarios of the parallel-slots study below) change that: `old` asks lore then photo for each
  // creature, one at a time (Booth Six v9); `new` asks every photo first, then every lore, `pagePar` at once.
  const par = env.cfg.pagePar ?? 1;
  const todo = env.cfg.order === "old" ? picks.flatMap((m) => [lore(m), photo(m)])
    : env.cfg.order === "new" ? [...picks.map(photo), ...picks.map(lore)]
    : [...picks.map(photo), ...(env.cfg.rooms === false ? [] : [{ recipe: "room" }])];
  rec.runStart = sim.t;
  rec.events = [];

  async function doWant(want) {
    let done = false;
    for (let attempt = 1; attempt <= JOB_ATTEMPTS && !done; attempt++) {
      const jobStart = sim.t;
      let run;
      for (;;) {
        run = await call("run", "POST", "/_platform/v1/ai/run", { cookies: jar, body: want });
        if (run.throttled || run.status === 503) {
          if (sim.t - jobStart > 300) break;
          await sim.sleep(r.between(2, 6));
          continue;
        }
        break;
      }
      if (run.status === 429 && run.json?.error === "busy") {
        rec.busy = (rec.busy ?? 0) + 1;
        attempt--; // the page waits and asks again; that is not a failed attempt
        await sim.sleep(r.between(5, 12));
        continue;
      }
      if (par > 1 && run.status === 429 && run.json?.job) {
        // All of this player's slots are taken: wait for one to free (the page does not poll a job that isn't its own).
        rec.slotsFull = (rec.slotsFull ?? 0) + 1;
        attempt--;
        await sim.sleep(r.between(2, 4));
        continue;
      }
      const jobId = run.json?.job;
      if (jobId && want.recipe === "creature") {
        // What the run was, from the job item (the page itself can't tell a wait from a generation).
        const k = run.status === 200 ? "hit" : run.status === 429 ? "lockHeld" : typeof (await env.p.db.get(playerPk(APP, p.did), `job#${jobId}`))?.waiting === "string" ? "waiting" : "generating";
        env.runKinds[k] = (env.runKinds[k] ?? 0) + 1;
      }
      if (!jobId || ![200, 202, 429].includes(run.status)) {
        rec.runRefused = (rec.runRefused ?? 0) + 1;
        if (run.status === 429 && run.json?.error === "over budget") rec.overBudget = (rec.overBudget ?? 0) + 1;
        if (run.status === 429 && run.json?.error === "over budget") break; // the page gives up on this one
        await sim.sleep(r.between(5, 15));
        continue;
      }
      const pollStart = sim.t;
      let status = null;
      while (sim.t - pollStart < 900) {
        await sim.sleep(r.between(...POLL_S));
        const j = await call("poll", "GET", `/_platform/v1/ai/jobs/${jobId}`, { cookies: jar });
        if (j.throttled) continue;
        if (j.status !== 200) {
          status = `http-${j.status}`;
          break;
        }
        if (j.json.status === "done" || j.json.status === "failed") {
          status = j.json.status;
          break;
        }
      }
      if (status === "done") {
        // The page loads the image.
        if (want.recipe !== "lore") {
          for (let k = 0; k < 20; k++) {
            const m = await call("media", "GET", `/_platform/v1/media/${jobId}`, { cookies: jar });
            if (!m.throttled) break;
            await sim.sleep(r.between(2, 6));
          }
        }
        rec.jobsDone = (rec.jobsDone ?? 0) + 1;
        rec.jobS = [...(rec.jobS ?? []), sim.t - jobStart];
        rec.events.push({ recipe: want.recipe, ref: want.ref, t: sim.t - rec.runStart });
        done = true;
      } else {
        rec.jobFailures = (rec.jobFailures ?? 0) + 1;
        await sim.sleep(r.between(3, 8));
      }
    }
    return done;
  }

  let next = 0;
  async function lane() {
    while (next < todo.length && !rec.stuck) {
      const want = todo[next++];
      if (!(await doWant(want))) {
        rec.stuck = `job-${want.recipe}`;
        return;
      }
      await sim.sleep(r.between(1, 3));
    }
  }
  await Promise.all(Array.from({ length: par }, lane));
  rec.finishedAt = sim.t;
}

// --- one scenario -------------------------------------------------------------------------

async function runScenario(cfg) {
  const { name, pool = 400, limit = 10, arrivalS = 600, seed = 7, players = PLAYERS, imageS, textS, slots, appviewLimit = 3000, appCapUsd = APP_MONTH_CAP_USD, sharedIp = null, workerCap, retryS, admitCap } = cfg;
  const sim = new Sim();
  const world = buildWorld({ players, pool, mutuals: MOOTS_EACH, seed });
  const prices = JSON.parse(ENV.PRICES);
  const appview = new FakeAppView({ sim, rng: rng(seed + 1), world, limit: appviewLimit });
  const repos = fakeRepos({ sim, rng: rng(seed + 2) });
  const oa = fakeOAuth({ sim, rng: rng(seed + 3), world });
  const openai = fakeOpenAI({ sim, rng: rng(seed + 4), prices, ...(imageS ? { imageS } : {}), ...(textS ? { textS } : {}), ...(cfg.failRate !== undefined ? { failRate: cfg.failRate } : {}) });
  const avatars = fakeAvatars({ sim, rng: rng(seed + 5) });

  const config = testConfig();
  config.apps[APP] = { enabled: true, allowlist_dids: world.players.map((p) => p.did), caps: { ai_usd_per_app_month: appCapUsd, ai_usd_per_player_day: PLAYER_DAY_CAP_USD }, ...(slots !== undefined ? { ai_slots: slots } : {}) };
  let lambda;
  const p = testPlatform({
    config,
    manifest: JSON.stringify(MANIFEST),
    env: { ...ENV },
    bsky: appview,
    repos,
    oauth: oa.oauth,
    handles: oa.handles,
    openai,
    avatars,
    lambda: { invokeSelf: (payload) => lambda.invokeSelf(payload) },
  });
  p.clock.now = sim.now;
  p.ssm.params[ENV.OPENAI_KEY_PARAM] = "sk-fake-not-a-real-key";
  p.ssm.params[ENV.REF_SECRET_PARAM] = "ref-secret-fake-for-the-load-test";
  const platformHandler = createHandler(() => p.platform);
  // A proposed admission cap, modelled here (the platform has none): a run that would add a job
  // past `admitCap` jobs in flight (queued for a slot or running) is answered 429 {error: "busy"}
  // before anything is reserved. It also turns away the runs that would have been free hits or waits.
  const handler = admitCap
    ? async (event) => {
        const http = event.requestContext?.http;
        if (http?.method === "POST" && event.rawPath === "/_platform/v1/ai/run" && lambda.workers.invoked - lambda.workers.finished >= admitCap) {
          lambda.busy = (lambda.busy ?? 0) + 1;
          return { statusCode: 429, headers: {}, body: '{"error":"busy"}', isBase64Encoded: false };
        }
        return platformHandler(event);
      }
    : platformHandler;
  lambda = new FakeLambda({ sim, rng: rng(seed + 6), limit, handler, ...(workerCap ? { workerCap } : {}), ...(retryS ? { retryS } : {}) });

  // The platform logs one JSON line a request; keep only the tally.
  const logs = {};
  const realLog = console.log;
  console.log = (line) => {
    try {
      const e = JSON.parse(line);
      if (e.status >= 400 || e.outcome) {
        const k = `${e.call ?? "-"} ${e.status ?? ""} ${e.outcome ?? ""} ${e.reason ?? ""}`.trim();
        logs[k] = (logs[k] ?? 0) + 1;
      }
    } catch {
      /* not ours */
    }
  };
  const stats = newStats();
  const runKinds = {};
  const env = { sim, lambda, stats, r: rng(seed + 7), sharedIp, p, runKinds, cfg };
  const arrivals = rng(seed + 8);
  const recs = world.players.map((pl) => ({ i: pl.i }));
  let finished = 0;
  const started = Date.now();
  try {
    // The app's signing key is made on first use with real (thread pool) crypto, which virtual time can't wait for: make it now.
    assert.equal((await p.platform.handle(request({ path: "/_platform/oauth/jwks.json" }))).status, 200);
    world.players.forEach((pl, i) => {
      const pr = rng(seed * 1000 + i);
      const start = arrivals() * arrivalS;
      playPlayer({ ...env, r: pr }, pl, start, recs[i]).catch((err) => {
        recs[i].crashed = String(err?.stack ?? err);
      }).finally(() => finished++);
    });
    await sim.run(() => finished === players);
  } finally {
    console.log = realLog;
  }
  const wallMs = Date.now() - started;
  const endT = sim.t;

  // The state left behind.
  const items = await p.db.scan({ pkPrefix: `app#${APP}` });
  const meter = await p.db.scan({ pkPrefix: "meter#" });
  const jobs = items.filter((it) => it.sk.startsWith("job#"));
  const sharedPending = items.filter((it) => it.pk.endsWith("/shared") && it.status === "pending");
  const locks = items.filter((it) => it.sk.startsWith("lock#ai") || it.sk.startsWith("inflight#"));
  const globalHeld = (await p.db.query("ai#global")).length;
  const dayItems = items.filter((it) => it.sk.startsWith("meter#day#"));
  const monthApp = meter.find((it) => it.sk === `app#${APP}`);
  const monthAll = meter.find((it) => it.sk === "all");
  const tripped = meter.find((it) => it.pk === "meter#tripped");
  const sharedPuts = p.s3.puts.filter((x) => x.key.startsWith(`media/${APP}/shared/`)).map((x) => x.key);
  const sharedObjects = new Set(sharedPuts);

  const logins = recs.filter((x) => x.loginS !== undefined);
  const callbackS = recs.flatMap((x) => x.callbackS ?? []);
  const clientIds = Object.entries(stats);
  const sumKind = (field) => Object.fromEntries(clientIds.map(([k, s]) => [k, s[field]]));
  const pageRequests = sum(clientIds.map(([, s]) => s.attempts));
  const loginPhaseCalls = oa.callbacks;
  const feedCalls = appview.byNsid["app.bsky.feed.getAuthorFeed"] ?? 0;
  const appviewTotal = appview.accepted + appview.rejected;

  return {
    cfg,
    runKinds,
    endT,
    wallMs,
    sim,
    recs,
    logs,
    stats,
    pageRequests,
    lambda,
    appview,
    openai,
    repos,
    avatars,
    oauth: oa,
    p,
    jobs,
    sharedPending,
    locks,
    globalHeld,
    dayItems,
    monthApp,
    monthAll,
    tripped,
    sharedPuts,
    sharedObjects,
    loginsOk: logins.length,
    loginS: logins.map((x) => x.loginS),
    callbackS,
    loginTries: recs.map((x) => x.loginTries ?? 0),
    throttled: sumKind("lambda429"),
    platform429: sumKind("platform429"),
    appviewTotal,
    appviewLoginCalls: appviewTotal - feedCalls,
    loginPhaseCalls,
    feedCalls,
    stuck: recs.filter((x) => x.stuck || x.crashed),
    totalSpentMicro: monthApp?.spent_micro ?? 0,
  };
}

const memo = new Map();
const scenario = (cfg) => {
  if (!memo.has(cfg.name)) memo.set(cfg.name, runScenario(cfg));
  return memo.get(cfg.name);
};

const SCENARIOS = {
  a400: { name: "a: uniform 10 min, pool 400, limit 10", pool: 400, arrivalS: 600, limit: 10 },
  a400x25: { name: "a: uniform 10 min, pool 400, limit 25", pool: 400, arrivalS: 600, limit: 25 },
  a2000: { name: "a: uniform 10 min, pool 2000, limit 10", pool: 2000, arrivalS: 600, limit: 10 },
  b400: { name: "b: burst 60 s, pool 400, limit 10", pool: 400, arrivalS: 60, limit: 10 },
  c400: { name: "c: burst 60 s, pool 400, limit 25", pool: 400, arrivalS: 60, limit: 25 },
  wcap: { name: "d1: burst 60 s, pool 400, limit 10, proposed worker cap 7 (a deferral every 10-20 s)", pool: 400, arrivalS: 60, limit: 10, workerCap: 7, retryS: [10, 20] },
  admit: { name: "d2: burst 60 s, pool 400, limit 10, proposed admission cap 8 jobs in flight", pool: 400, arrivalS: 60, limit: 10, admitCap: 8 },
  nat: { name: "e: burst 60 s, one shared IP (a venue), limit 10", pool: 400, arrivalS: 60, limit: 10, sharedIp: "192.0.2.200" },
  capped: { name: "f: burst 60 s, app month cap $3, limit 10", pool: 2000, arrivalS: 60, limit: 10, appCapUsd: 3 },
  avlimit: { name: "g: burst 60 s, AppView limit 60 per 5 min, limit 10", pool: 400, arrivalS: 60, limit: 10, appviewLimit: 60 },
};

// --- invariants every scenario must keep ---------------------------------------------------------

function invariants(key, { expectStuck = 0 } = {}) {
  const cfg = SCENARIOS[key];
  test(`${cfg.name}: no job is lost or run twice, nothing dangles`, async () => {
    const r = await scenario(cfg);
    assert.deepEqual(r.recs.filter((x) => x.crashed).map((x) => x.crashed), [], "a simulated page crashed");
    // Every worker event is delivered exactly once, and none is dropped or still waiting.
    for (const [job, n] of r.lambda.workers.deliveries) assert.equal(n, 1, `job ${job} delivered ${n} times`);
    assert.equal(r.lambda.workers.dropped, 0);
    assert.equal(r.lambda.queued, 0, "worker events still queued at the end");
    // Each job ran (claimed) at most once and ended at most once.
    for (const j of r.jobs) {
      assert.ok((j.runs ?? 0) <= 1 && (j.ends ?? 0) <= 1, `job ${j.sk} runs=${j.runs} ends=${j.ends}`);
      assert.ok(j.status === "done" || j.status === "failed", `job ${j.sk} left ${j.status}`);
    }
    // One OpenAI worker run per event, never more.
    assert.equal(r.jobs.filter((j) => j.reservation !== undefined && (j.runs ?? 0) === 1).length, r.lambda.workers.started);
    assert.deepEqual(r.sharedPending.map((x) => x.sk), [], "a shared claim is still pending");
    assert.deepEqual(r.locks.map((x) => x.pk), [], "a player's AI slot or in-flight mark is still held");
    assert.equal(r.globalHeld, 0, "a platform-wide AI slot is still held");
    assert.equal(r.tripped, undefined, "the meter tripped");
  });

  test(`${cfg.name}: shared images are made once each; OpenAI images add up`, async () => {
    const r = await scenario(cfg);
    // Each shared object was written once: no moot's image made twice.
    assert.equal(r.sharedPuts.length, r.sharedObjects.size, "a shared image was stored twice");
    const roomsDone = r.jobs.filter((j) => j.recipe === "room" && j.status === "done").length;
    const wasted = r.openai.imageFailures;
    // Every image call is a shared image, a room image, or an injected failure (nothing is made and thrown away).
    assert.equal(r.openai.images, r.sharedObjects.size + roomsDone + wasted);
    assert.ok(r.openai.images < NAIVE_IMAGES, `${r.openai.images} images vs ${NAIVE_IMAGES} naive`);
  });

  test(`${cfg.name}: spend stays under the caps and is never under-counted`, async () => {
    const r = await scenario(cfg);
    const cap = Math.floor((r.cfg.appCapUsd ?? APP_MONTH_CAP_USD) * 1e6);
    assert.ok(r.totalSpentMicro <= cap, `app month ${r.totalSpentMicro} > cap ${cap}`);
    assert.equal(r.monthAll.spent_micro, r.totalSpentMicro);
    assert.equal(sum(r.dayItems.map((d) => d.spent_micro)), r.totalSpentMicro, "the days don't add up to the month");
    for (const d of r.dayItems) assert.ok(d.spent_micro <= PLAYER_DAY_CAP_USD * 1e6, `a player's day is over $${PLAYER_DAY_CAP_USD}`);
    // What the meter charged is at least what OpenAI billed (failed calls keep their whole reserve).
    assert.ok(r.totalSpentMicro >= Math.floor(r.openai.usd * 1e6), "the meter charged less than the calls cost");
  });

  if (expectStuck === null) return;
  test(`${cfg.name}: no player is stuck`, async () => {
    const r = await scenario(cfg);
    assert.equal(r.stuck.length, expectStuck, `stuck: ${JSON.stringify(r.stuck.map((x) => [x.i, x.stuck]))}`);
  });
}

// --- the acceptance tests --------------------------------------------------------------------------
//
// Reserved concurrency is 25 in apps.tf (it was 10: AI workers took every slot and a
// third of page requests were throttled in a burst). The "limit 10" scenarios stay as the
// comparison. Behaviour not yet there would be marked `todo` (it runs and does not fail the run).

const AI_STARVES_PAGES =
  "AI workers take every reserved slot (nothing caps them) and a throttled async event is retried only every 1-2 minutes, so login, callback, run and poll requests get 429 from the function URL. Fix in src: a platform-wide cap on concurrent AI workers that leaves slots for page requests (see the report).";
const throttledShare = (r) => sum(Object.values(r.throttled)) / r.pageRequests;
const loginThrottles = (r) => (r.throttled.login ?? 0) + (r.throttled.callback ?? 0);

// (a) 30 logins spread uniformly over 10 minutes
for (const k of ["a400", "a2000"]) {
  invariants(k);
  test(`${SCENARIOS[k].name}: all 30 logins succeed within the 10 minutes' patience`, async () => {
    const r = await scenario(SCENARIOS[k]);
    assert.equal(r.loginsOk, PLAYERS);
    assert.ok(Math.max(...r.loginS) <= LOGIN_PATIENCE_S);
  });
}
test("a: pool 400, limit 25 (apps.tf): signing in needs at most one retry, whatever the earlier players' AI jobs are doing", async () => {
  const r = await scenario(SCENARIOS.a400x25);
  assert.ok(Math.max(...r.loginTries) <= 2, `a player needed ${Math.max(...r.loginTries)} login tries (login 429s ${r.throttled.login}, callback 429s ${r.throttled.callback})`);
});

// (b) the worst case: 30 logins inside a minute
invariants("b400");
test("b: burst 60 s, pool 400, limit 10: all 30 logins succeed within the 10 minutes' patience", async () => {
  const r = await scenario(SCENARIOS.b400);
  assert.equal(r.loginsOk, PLAYERS);
  assert.ok(Math.max(...r.loginS) <= LOGIN_PATIENCE_S);
});
test("b: burst 60 s, pool 400, limit 10: the AppView limit (3000 per 5 min) is nowhere near reached, and no login hits it", async () => {
  const r = await scenario(SCENARIOS.b400);
  assert.equal(r.appview.rejected, 0);
  assert.ok(r.appview.peakWindow < 3000 * 0.1, `peak ${r.appview.peakWindow} of 3000`);
});
test("b: burst 60 s, pool 400, limit 25 (apps.tf): signing in needs at most 3 tries", async () => {
  const r = await scenario(SCENARIOS.c400);
  assert.ok(Math.max(...r.loginTries) <= 3, `a player needed ${Math.max(...r.loginTries)} login tries`);
});
test("b: burst 60 s, pool 400, limit 25 (apps.tf): AI jobs are not left waiting for a slot past the worker's own start deadline (300 s)", async () => {
  // ai.mjs fails a job whose worker starts more than START_BY_SECONDS (300 s) after the run;
  // with throttled events retried every 1-2 minutes, some did at limit 10 (3 to 6 jobs a run), and the player re-ran for nothing.
  const r = await scenario(SCENARIOS.c400);
  assert.equal(r.lambda.workers.delaysS.filter((d) => d > 300).length, 0);
});

// (c) the same burst with 10 vs 25 reserved concurrent executions
invariants("c400");
test("c: the old limit of 10 is the reason for 25: a third of page requests were throttled in the burst", async () => {
  const r = await scenario(SCENARIOS.b400);
  assert.ok(throttledShare(r) > 0.2, `${(100 * throttledShare(r)).toFixed(1)}% of ${r.pageRequests} page requests throttled`);
});
test("c: at limit 25, at most 5% of page requests are throttled and no login is throttled more than twice", async () => {
  const r = await scenario(SCENARIOS.c400);
  assert.ok(throttledShare(r) <= 0.05, `${(100 * throttledShare(r)).toFixed(1)}%`);
  assert.ok(Math.max(...r.loginTries) <= 2);
});
test("c: 25 slots throttle page requests several times less than 10, and finish every player sooner", async () => {
  const lo = await scenario(SCENARIOS.b400);
  const hi = await scenario(SCENARIOS.c400);
  assert.ok(sum(Object.values(hi.throttled)) * 5 < sum(Object.values(lo.throttled)));
  assert.ok(hi.endT < lo.endT);
});

// d: what the two proposed mitigations would do (modelled in the dispatcher; the platform has neither)
invariants("wcap");
test("d1: capping AI workers at 7 of 10 keeps page requests alive (at most 5% throttled), but jobs still wait", async () => {
  const r = await scenario(SCENARIOS.wcap);
  assert.ok(throttledShare(r) <= 0.05, `${(100 * throttledShare(r)).toFixed(1)}% throttled`);
  assert.equal(r.loginsOk, PLAYERS);
});
invariants("admit");
test("d2: admitting at most 8 AI jobs in flight: page requests are not throttled (<= 5%), no worker waits over 2 minutes, every login is quick", async () => {
  const r = await scenario(SCENARIOS.admit);
  assert.ok(throttledShare(r) <= 0.05, `${(100 * throttledShare(r)).toFixed(1)}% throttled`);
  assert.equal(r.lambda.workers.delaysS.filter((d) => d > 120).length, 0, "a worker waited more than 2 minutes for a slot");
  assert.equal(r.loginsOk, PLAYERS);
  assert.ok(Math.max(...r.loginTries) <= 2);
});

// e: 30 players behind one IP
invariants("nat");
test("e: 30 players behind one IP: logins are limited to 10 a minute per IP, and all still get in within 10 minutes", async () => {
  const r = await scenario(SCENARIOS.nat);
  assert.equal(r.loginsOk, PLAYERS);
  assert.ok(sum(Object.values(r.platform429)) > 0, "expected the per-IP login limit to bite");
  assert.ok(Math.max(...r.loginS) <= LOGIN_PATIENCE_S);
});

// f: the meter's cap
invariants("capped", { expectStuck: null });
test("f: with a $3 app cap the meter refuses over budget, spends no more than the cap, and strands nobody mid-job", async () => {
  const r = await scenario(SCENARIOS.capped);
  assert.ok(r.totalSpentMicro <= 3e6);
  assert.ok(r.recs.some((x) => x.overBudget), "expected some player to be told over budget");
  assert.equal(r.jobs.filter((j) => j.status === "queued" || j.status === "running").length, 0);
  // Every stuck player was told so (over budget), none is waiting on a job that will never end.
  for (const x of r.stuck) assert.ok(x.overBudget, `player ${x.i} stuck as ${x.stuck} without being told over budget`);
});

// g: the AppView's per-IP limit exhausted (a synthetic limit of 60 per 5 minutes: the real 3000 is ~500 logins)
invariants("avlimit", { expectStuck: null });
test("g: with the AppView limit exhausted, logins fail closed (no session, nothing half written) and never pass the limit", async () => {
  const r = await scenario(SCENARIOS.avlimit);
  assert.ok(r.appview.rejected > 0, "expected the AppView to answer 429");
  assert.ok(r.appview.peakWindow <= 60);
  const sessions = r.p.db.scan ? (await r.p.db.scan({ pkPrefix: "session#" })).filter((x) => x.sk === "session").length : null;
  assert.equal(sessions, r.loginsOk, "a session exists for a login that was refused");
  assert.ok(r.logs["GET /_platform/v1/auth/callback 503  appview_failed"] > 0);
});

// --- parallel slots: how long until the first, third and eighth creature ---------------------------------
//
// A player (after sign-in) makes 8 creatures: a photo (shared image recipe) and a lore (text), for 8
// moots. `old` is Booth Six v9's way: lore, photo, lore, photo, one job at a time (slots 1).
// `new` asks the 8 photos first and the 8 lores after, `pagePar` at once (slots = pagePar).
// OpenAI latency is set to what the game's author measured and a typical text call: a photo takes 9-13 s
// (the default of the older scenarios above is 20-60 s), a lore 2.5-4 s. Image failures are off so the
// numbers are the plain path (the older scenarios keep their 2%). Lambda limit 25 (apps.tf).

const STUDY = { pool: 400, limit: 25, imageS: [9, 13], textS: [2.5, 4], failRate: 0, rooms: false };
const SLOTS_SCENARIOS = {
  soloOld: { ...STUDY, name: "solo, one at a time, lore then photo (v9)", players: 1, arrivalS: 1, slots: 1, pagePar: 1, order: "old" },
  soloNew1: { ...STUDY, name: "solo, one at a time, photos first", players: 1, arrivalS: 1, slots: 1, pagePar: 1, order: "new" },
  soloNew3: { ...STUDY, name: "solo, 3 at once, photos first", players: 1, arrivalS: 1, slots: 3, pagePar: 3, order: "new" },
  soloNew4: { ...STUDY, name: "solo, 4 at once, photos first", players: 1, arrivalS: 1, slots: 4, pagePar: 4, order: "new" },
  burstOld: { ...STUDY, name: "12 at once (10 s), one at a time, lore then photo (v9)", players: 12, arrivalS: 10, slots: 1, pagePar: 1, order: "old" },
  burstNew3: { ...STUDY, name: "12 at once (10 s), 3 at once, photos first", players: 12, arrivalS: 10, slots: 3, pagePar: 3, order: "new" },
  burstNew4: { ...STUDY, name: "12 at once (10 s), 4 at once, photos first", players: 12, arrivalS: 10, slots: 4, pagePar: 4, order: "new" },
  slotsFull: { ...STUDY, name: "12 at once (10 s), page tries 4 at once but the app allows 2", players: 12, arrivalS: 10, slots: 2, pagePar: 4, order: "new" },
  burst30New4: { ...STUDY, name: "30 at once (10 s), 4 at once, photos first", players: 30, arrivalS: 10, slots: 4, pagePar: 4, order: "new" },
};

// Seconds from the player's first run until the k-th photo / the last lore, per player.
const nth = (rec, recipe, k) => rec.events.filter((e) => e.recipe === recipe).map((e) => e.t).sort((a, b) => a - b)[k - 1];
function study(r) {
  const col = (recipe, k) => r.recs.map((x) => nth(x, recipe, k)).filter((v) => v !== undefined);
  const med = (a) => percentile(a, 50);
  return {
    first: [med(col("creature", 1)), Math.max(...col("creature", 1))],
    third: [med(col("creature", 3)), Math.max(...col("creature", 3))],
    eighth: [med(col("creature", 8)), Math.max(...col("creature", 8))],
    allLore: [med(col("lore", 8)), Math.max(...col("lore", 8))],
    photos: col("creature", 8).length,
  };
}
for (const [key, cfg] of Object.entries(SLOTS_SCENARIOS)) {
  invariants_for(cfg);
  void key;
}
function invariants_for(cfg) {
  test(`${cfg.name}: everyone gets all 8 photos and 8 lores, nothing dangles, caps hold`, async () => {
    const r = await runStudy(cfg);
    assert.deepEqual(r.recs.filter((x) => x.crashed).map((x) => x.crashed), []);
    assert.deepEqual(r.stuck.map((x) => x.stuck), []);
    for (const x of r.recs) assert.equal(x.events.length, 16);
    assert.deepEqual(r.locks.map((x) => x.pk), []);
    assert.equal(r.globalHeld, 0);
    assert.equal(r.tripped, undefined);
    for (const j of r.jobs) assert.ok((j.runs ?? 0) <= 1 && (j.ends ?? 0) <= 1);
    assert.deepEqual(r.sharedPending.map((x) => x.sk), [], "a shared claim is still pending");
    assert.equal(r.jobs.filter((j) => j.reservation !== undefined && (j.runs ?? 0) === 1).length, r.lambda.workers.started);
    for (const [job, n] of r.lambda.workers.deliveries) assert.equal(n, 1, `job ${job} delivered ${n} times`);
    for (const d of r.dayItems) assert.ok(d.spent_micro <= PLAYER_DAY_CAP_USD * 1e6);
    assert.ok(r.totalSpentMicro <= APP_MONTH_CAP_USD * 1e6);
    assert.ok(r.totalSpentMicro >= Math.floor(r.openai.usd * 1e6));
  });
}
const studyMemo = new Map();
const runStudy = (cfg) => {
  if (!studyMemo.has(cfg.name)) studyMemo.set(cfg.name, runScenario(cfg));
  return studyMemo.get(cfg.name);
};

test("slots study: a lone player's 8th photo arrives several times sooner with 3 or 4 at once", async () => {
  const old = study(await runStudy(SLOTS_SCENARIOS.soloOld));
  const n3 = study(await runStudy(SLOTS_SCENARIOS.soloNew3));
  const n4 = study(await runStudy(SLOTS_SCENARIOS.soloNew4));
  assert.ok(n3.eighth[1] * 2 < old.eighth[1], `3 at once ${n3.eighth[1]} s vs ${old.eighth[1]} s`);
  assert.ok(n4.eighth[1] < n3.eighth[1]);
  assert.ok(n3.first[1] < old.first[1] + 1, "the first photo is never later");
});

test("slots study: 12 players at once with 4 slots each: the pages stay up, workers stay under the cap, nobody waits past the start deadline", async () => {
  for (const cfg of [SLOTS_SCENARIOS.burstNew3, SLOTS_SCENARIOS.burstNew4, SLOTS_SCENARIOS.burst30New4]) {
    const r = await runStudy(cfg);
    assert.ok(throttledShare(r) <= 0.05, `${cfg.name}: ${(100 * throttledShare(r)).toFixed(1)}% of page requests throttled`);
    assert.ok(r.lambda.peakWorkers <= 16, `${cfg.name}: ${r.lambda.peakWorkers} workers at once`);
    assert.equal(r.lambda.workers.delaysS.filter((d) => d > 120).length, 0, `${cfg.name}: a worker waited over 2 minutes for a slot`);
    assert.ok(Math.max(...r.loginTries) <= 2, `${cfg.name}: login tries`);
    assert.equal(sum(Object.values(r.platform429)), sum(r.recs.map((x) => x.busy ?? 0)), "every platform 429 was a busy answer");
  }
});

test("slots study: under load one player's four slots do not starve the others (every player's first photo is within 2.5x the median)", async () => {
  const r = await runStudy(SLOTS_SCENARIOS.burst30New4);
  const firsts = r.recs.map((x) => nth(x, "creature", 1));
  assert.ok(firsts.every((v) => v !== undefined));
  const med = percentile(firsts, 50);
  assert.ok(Math.max(...firsts) <= med * 2.5 + 30, `first photo: median ${med.toFixed(0)} s, worst ${Math.max(...firsts).toFixed(0)} s`);
});

test("slots study: a page that asks for more than its slots is told so and still finishes", async () => {
  const r = await runStudy(SLOTS_SCENARIOS.slotsFull);
  assert.ok(sum(r.recs.map((x) => x.slotsFull ?? 0)) > 0, "expected 429 {job} answers");
  assert.deepEqual(r.stuck, []);
});

test("slots study report", async () => {
  if (process.env.LOAD_REPORT === "0") return;
  const out = ["", "PARALLEL SLOTS STUDY (virtual time, seconds from a player's first run; median / worst player)"];
  out.push(["scenario".padEnd(58), "1st photo", "3rd photo", "8th photo", "8th lore", "busy429", "slotsFull", "peak workers", "429 pages", "OpenAI $"].join(" | "));
  for (const cfg of Object.values(SLOTS_SCENARIOS)) {
    const r = await runStudy(cfg);
    const st = study(r);
    const f = ([m, w]) => `${m.toFixed(0)} / ${w.toFixed(0)}`;
    out.push([cfg.name.padEnd(58), f(st.first), f(st.third), f(st.eighth), f(st.allLore), sum(r.recs.map((x) => x.busy ?? 0)), sum(r.recs.map((x) => x.slotsFull ?? 0)), r.lambda.peakWorkers, sum(Object.values(r.throttled)), r.openai.usd.toFixed(2)].join(" | "));
  }
  process.stderr.write(`${out.join("\n")}\n`);
});

test("the platform-wide AI job cap leaves at least 9 of apps.tf's reserved concurrent executions for page requests", async () => {
  const { readFileSync } = await import("node:fs");
  const tf = readFileSync(new URL("../../apps.tf", import.meta.url), "utf8");
  const reserved = Number(/reserved_concurrent_executions\s*=\s*(\d+)/.exec(tf)?.[1]);
  const { CEILINGS } = await import("../src/config.mjs");
  assert.ok(reserved >= 25, "apps.tf reserves 25 (and the account limit allows it, AUDIENCE.md step 3)");
  assert.ok(reserved - CEILINGS.ai_jobs_at_once >= 9, `reserved ${reserved}, AI jobs at once ${CEILINGS.ai_jobs_at_once}`);
});

// --- the report ------------------------------------------------------------------------------------------

const f1 = (x) => (x === null || x === undefined ? "-" : Number(x).toFixed(1));
const usd = (micro) => `$${(micro / 1e6).toFixed(2)}`;

function row(r) {
  const t = sum(Object.values(r.throttled));
  const pt = r.throttled;
  const jobsRun = r.lambda.workers.started;
  const delays = r.lambda.workers.delaysS;
  const tooOld = delays.filter((d) => d > 300).length;
  const failedJobs = r.jobs.filter((j) => j.status === "failed").length;
  const k = r.runKinds;
  return {
    scenario: r.cfg.name,
    "logins ok": `${r.loginsOk}/${PLAYERS}`,
    "login s p50/p95/max": `${f1(percentile(r.loginS, 50))}/${f1(percentile(r.loginS, 95))}/${f1(Math.max(...r.loginS))}`,
    "callback s p50/p95": `${f1(percentile(r.callbackS, 50))}/${f1(percentile(r.callbackS, 95))}`,
    "login tries max": Math.max(...r.loginTries),
    "page 429 total": t,
    "429 by call": Object.entries(pt).filter(([, n]) => n).map(([k, n]) => `${k}:${n}`).join(" ") || "-",
    "platform 429": Object.entries(r.platform429).filter(([, n]) => n).map(([k, n]) => `${k}:${n}`).join(" ") || "-",
    "page reqs": r.pageRequests,
    "peak conc (http/workers)": `${r.lambda.peak} (${r.lambda.peakHttp}/${r.lambda.peakWorkers})`,
    "slots full s": Math.round(r.lambda.saturatedS),
    "AppView calls": `${r.appview.accepted} (+${r.appview.rejected} refused)`,
    "AppView/login-callback": f1(r.appviewLoginCalls / Math.max(1, r.loginPhaseCalls)),
    "AppView peak/min, peak/5min": `${Math.max(0, ...r.appview.perMinute.values())}, ${r.appview.peakWindow}`,
    "closeness reads": r.repos.calls,
    "worker events": jobsRun,
    "creature runs: generating/waiting/hit/lock": `${k.generating ?? 0}/${k.waiting ?? 0}/${k.hit ?? 0}/${k.lockHeld ?? 0}`,
    "callbacks that ran": r.loginPhaseCalls,
    "OpenAI images / naive": `${r.openai.images} / ${NAIVE_IMAGES}`,
    "shared images made": r.sharedObjects.size,
    "text calls": r.openai.texts,
    "injected failures img/text": `${r.openai.imageFailures}/${r.openai.textFailures}`,
    "worker start delay p50/max s": `${f1(percentile(delays, 50))}/${f1(Math.max(0, ...delays))}`,
    "workers started >300 s late": tooOld,
    "failed jobs": failedJobs,
    "OpenAI cost": `$${r.openai.usd.toFixed(2)}`,
    "meter charged": usd(r.totalSpentMicro),
    "max player day": usd(Math.max(0, ...r.dayItems.map((d) => d.spent_micro))),
    "runs told busy (proposed cap)": r.lambda.busy ?? 0,
    "over budget seen": r.recs.reduce((a, x) => a + (x.overBudget ?? 0), 0),
    "stuck players": r.stuck.length,
    "players done p50/max s": `${f1(percentile(r.recs.map((x) => x.finishedAt), 50))}/${f1(Math.max(...r.recs.map((x) => x.finishedAt)))}`,
    "virtual end s": Math.round(r.endT),
    "wall ms": r.wallMs,
  };
}

test("report", async () => {
  const rows = [];
  for (const cfg of Object.values(SCENARIOS)) rows.push(row(await scenario(cfg)));
  if (process.env.LOAD_REPORT === "0") return;
  const keys = Object.keys(rows[0]);
  const out = ["", "LOAD TEST REPORT (virtual time; all seconds are real, unscaled seconds)"];
  for (const k of keys) out.push(`${k.padEnd(42)} ${rows.map((r) => String(r[k])).join(" | ")}`);
  out.push("");
  for (const cfg of Object.values(SCENARIOS)) {
    const r = await scenario(cfg);
    out.push(`${cfg.name}: platform log tally ${JSON.stringify(r.logs)}`);
  }
  process.stderr.write(`${out.join("\n")}\n`);
});

after(() => {
  memo.clear();
});
