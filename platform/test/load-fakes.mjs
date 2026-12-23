// Fakes for the load test (load.test.mjs): a virtual-time simulator, a fake
// Lambda dispatcher with a concurrency limit, a fake AppView with the egress-IP
// rate limit, a fake OpenAI and the OAuth, handle, PDS and avatar fakes the
// platform's login needs. Nothing here touches the network, AWS or a real
// account; every DID is did:plc: + 24 of a-z2-7 and every handle ends in .test.
//
// TIME. Everything runs in virtual time (seconds, as a float): sim.sleep(s)
// parks the caller until the simulator, which only advances when all other
// work has run dry, reaches that time. There is no scale factor: one virtual
// second costs no wall time and the results are in real (unscaled) seconds.
// The platform's clock (epoch seconds, used by the Db's TTLs, the meter, the
// job age checks and the rate limits) is BASE + floor(sim.t), so it always
// agrees with the simulator. What this does NOT model is the CPU time of the
// platform's own code (it counts as zero) and DynamoDB/SSM/S3 latency, except
// for one flat service time per request (FakeLambda's baseServiceS).

export const BASE_EPOCH = 1_800_000_000;

// A small seeded RNG (mulberry32): the same seed, the same run.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.between = (lo, hi) => lo + (hi - lo) * next();
  next.int = (n) => Math.floor(next() * n);
  next.chance = (p) => next() < p;
  next.shuffle = (arr) => {
    const a2 = [...arr];
    for (let i = a2.length - 1; i > 0; i--) {
      const j = next.int(i + 1);
      [a2[i], a2[j]] = [a2[j], a2[i]];
    }
    return a2;
  };
  return next;
}

export const sum = (xs) => xs.reduce((a, b) => a + b, 0);
export function percentile(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

// --- virtual time ------------------------------------------------------------

export class Sim {
  constructor() {
    this.t = 0;
    this.seq = 0;
    this.heap = [];
    this.steps = 0;
  }

  at(time, fn) {
    const h = this.heap;
    h.push({ time, seq: this.seq++, fn });
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.#less(h[p], h[i])) break;
      [h[p], h[i]] = [h[i], h[p]];
      i = p;
    }
  }

  #less(a, b) {
    return a.time < b.time || (a.time === b.time && a.seq < b.seq);
  }

  #pop() {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && this.#less(h[l], h[m])) m = l;
        if (r < h.length && this.#less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]];
        i = m;
      }
    }
    return top;
  }

  sleep(seconds) {
    return new Promise((resolve) => this.at(this.t + Math.max(0, seconds), resolve));
  }

  after(seconds, fn) {
    this.at(this.t + Math.max(0, seconds), fn);
  }

  /** The platform's clock: epoch seconds, in step with the simulator. */
  now = () => BASE_EPOCH + Math.floor(this.t);

  /** Runs until done() is true. Time only moves when every other promise has settled. */
  async run(done, { horizonS = 6 * 3600 } = {}) {
    for (;;) {
      // Let every continuation that can run, run: all the fakes are promises, so one macrotask turn drains them.
      await new Promise((r) => setImmediate(r));
      if (done()) return;
      if (!this.heap.length) throw new Error(`simulation stalled at t=${this.t.toFixed(1)}s with work outstanding`);
      if (this.heap[0].time > horizonS) throw new Error(`simulation passed its horizon (${horizonS} s)`);
      const e = this.#pop();
      this.t = Math.max(this.t, e.time);
      this.steps++;
      e.fn();
    }
  }
}

// --- ids ---------------------------------------------------------------------

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function enc(n, width) {
  let s = "";
  let x = n;
  do {
    s = B32[x % 32] + s;
    x = Math.floor(x / 32);
  } while (x > 0);
  return s.padStart(width, "a");
}
/** A fake DID: did:plc: + 24 of a-z2-7. kind is one letter, so the kinds never collide. */
export const fakeDid = (kind, n) => `did:plc:${kind}${enc(n, 23)}`;
export const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake image data for the load test")]);

// --- the world: who follows whom ---------------------------------------------

/**
 * `players` players, each with `mutuals` moots drawn without replacement from a
 * pool of `pool` distinct accounts (the smaller the pool, the more the players
 * overlap), plus accounts they follow that don't follow back and accounts that
 * follow them that they don't follow back.
 */
export function buildWorld({ players = 30, pool = 400, mutuals = 50, extraFollows = 70, extraFollowers = 20, seed = 1 } = {}) {
  const r = rng(seed);
  const profile = (did, handle, display, cid) => ({ did, handle, displayName: display, avatar: `https://cdn.bsky.app/img/avatar/plain/${did}/${cid}@jpeg` });
  const mootProfiles = Array.from({ length: pool }, (_, m) => {
    const did = fakeDid("m", m);
    return profile(did, `moot-${m}.test`, `Fake Moot ${m}`, `bafkrei${enc(m, 12)}`);
  });
  const list = Array.from({ length: players }, (_, i) => {
    const did = fakeDid("p", i);
    const picked = r.shuffle(Array.from({ length: pool }, (_, m) => m)).slice(0, mutuals);
    const others = Array.from({ length: extraFollows }, (_, k) => {
      const d = fakeDid("x", i * 1000 + k);
      return profile(d, `other-${i}-${k}.test`, `Fake Other ${i}-${k}`, `bafkrei${enc(i * 1000 + k, 12)}`);
    });
    const fans = Array.from({ length: extraFollowers }, (_, k) => {
      const d = fakeDid("y", i * 1000 + k);
      return profile(d, `fan-${i}-${k}.test`, `Fake Fan ${i}-${k}`, `bafkrei${enc(i * 1000 + k, 12)}`);
    });
    const follows = r.shuffle([...picked.map((m) => mootProfiles[m]), ...others]);
    const followers = r.shuffle([...picked.map((m) => mootProfiles[m]), ...fans]);
    return { i, did, handle: `player-${i}.test`, follows, followers, mutualIdx: picked, ip: `192.0.2.${10 + i}`, ownProfile: profile(did, `player-${i}.test`, `Fake Player ${i}`, `bafkrei${enc(i, 12)}`) };
  });
  const byDid = new Map(list.map((p) => [p.did, p]));
  const byHandle = new Map(list.map((p) => [p.handle, p]));
  return { players: list, byDid, byHandle, mootProfiles, pool };
}

// --- the AppView -------------------------------------------------------------

/**
 * The public AppView: per-call latency, and a limit of `limit` requests per
 * `windowS` seconds per egress IP (all of the Lambda's calls share one IP in
 * this model). Over the limit: a 429 (thrown as the platform's real client
 * throws on a non-2xx), which the platform does NOT retry.
 */
export class FakeAppView {
  constructor({ sim, rng: r, world, limit = 3000, windowS = 300, latencyS = [0.1, 0.4], pageSize = 100 }) {
    Object.assign(this, { sim, r, world, limit, windowS, latencyS, pageSize });
    this.times = []; // accepted request times, ascending
    this.byNsid = {};
    this.rejected = 0;
    this.accepted = 0;
    this.peakWindow = 0; // the most accepted calls in any windowS
    this.perMinute = new Map(); // clock minute -> accepted calls
    this.retryAfter = [];
  }

  #prune() {
    const cut = this.sim.t - this.windowS;
    let k = 0;
    while (k < this.times.length && this.times[k] <= cut) k++;
    if (k) this.times.splice(0, k);
  }

  async get(nsid, params = {}) {
    this.#prune();
    this.byNsid[nsid] = (this.byNsid[nsid] ?? 0) + 1;
    if (this.times.length >= this.limit) {
      this.rejected++;
      const wait = Math.ceil(this.times[0] + this.windowS - this.sim.t);
      this.retryAfter.push(wait);
      await this.sim.sleep(0.03);
      throw Object.assign(new Error("AppView answered 429"), { status: 429, retryAfter: wait });
    }
    this.times.push(this.sim.t);
    this.accepted++;
    this.peakWindow = Math.max(this.peakWindow, this.times.length);
    const minute = Math.floor(this.sim.t / 60);
    this.perMinute.set(minute, (this.perMinute.get(minute) ?? 0) + 1);
    await this.sim.sleep(this.r.between(...this.latencyS));
    return this.#answer(nsid, params);
  }

  #page(items, params) {
    const start = Number(params.cursor ?? 0);
    const limit = Math.min(Number(params.limit ?? this.pageSize), this.pageSize);
    const slice = items.slice(start, start + limit);
    return { slice, cursor: start + limit < items.length ? String(start + limit) : undefined };
  }

  #answer(nsid, params) {
    const w = this.world;
    switch (nsid) {
      case "app.bsky.graph.getFollows": {
        const p = w.byDid.get(params.actor);
        const { slice, cursor } = this.#page(p.follows, params);
        return { subject: { did: p.did }, follows: slice, ...(cursor ? { cursor } : {}) };
      }
      case "app.bsky.graph.getFollowers": {
        const p = w.byDid.get(params.actor);
        const { slice, cursor } = this.#page(p.followers, params);
        return { subject: { did: p.did }, followers: slice, ...(cursor ? { cursor } : {}) };
      }
      case "app.bsky.graph.getRelationships":
        return { actor: params.actor, relationships: params.others.map((did) => ({ $type: "app.bsky.graph.defs#relationship", did })) };
      case "app.bsky.actor.getProfiles":
        return { profiles: params.actors.map((d) => w.byDid.get(d)?.ownProfile).filter(Boolean) };
      case "app.bsky.feed.getAuthorFeed":
        return {
          feed: Array.from({ length: 30 }, (_, k) => ({
            post: { uri: `at://${params.actor}/app.bsky.feed.post/${k}`, author: { did: params.actor }, record: { $type: "app.bsky.feed.post", text: `fake post ${k} about harbors and night trams` } },
          })),
        };
      default:
        throw new Error(`fake AppView: ${nsid}`);
    }
  }
}

/** The player's own PDS and plc.directory (closeness): a DID document, and empty record collections. */
export function fakeRepos({ sim, rng: r, latencyS = [0.1, 0.3] }) {
  const repos = {
    calls: 0,
    async get(url) {
      repos.calls++;
      await sim.sleep(r.between(...latencyS));
      const u = new URL(url);
      if (u.pathname === "/xrpc/com.atproto.repo.listRecords") return { records: [] };
      const did = decodeURIComponent(u.pathname.slice(1));
      return { id: did, service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }] };
    },
  };
  return repos;
}

/** The OAuth client (PAR, then the code exchange) and the handle resolver, with latency. */
export function fakeOAuth({ sim, rng: r, world }) {
  const states = new Map();
  let n = 0;
  const o = {
    authorizes: 0,
    callbacks: 0,
    oauth: {
      client: () => ({
        async authorize(did, { state }) {
          o.authorizes++;
          await sim.sleep(r.between(0.25, 0.7));
          const id = `st${(n++).toString(36)}`;
          states.set(id, { did, state });
          return `https://bsky.fake.test/oauth/authorize?state=${id}`;
        },
        async callback(params) {
          o.callbacks++;
          await sim.sleep(r.between(0.4, 0.9));
          const id = params.get("state");
          const s = states.get(id);
          if (!s) throw new Error("unknown state");
          states.delete(id);
          return { did: s.did, state: s.state, session: { signOut: () => sim.sleep(0.15) } };
        },
      }),
    },
    handles: {
      async resolve(handle) {
        await sim.sleep(r.between(0.05, 0.25));
        return world.byHandle.get(handle)?.did ?? null;
      },
    },
  };
  return o;
}

export function fakeAvatars({ sim, rng: r }) {
  const a = {
    calls: 0,
    async get() {
      a.calls++;
      await sim.sleep(r.between(0.08, 0.2));
      return { bytes: Buffer.from("fake jpeg bytes"), type: "image/jpeg" };
    },
  };
  return a;
}

// --- OpenAI --------------------------------------------------------------------

export const IMAGE_USAGE = { input_tokens: 300, output_tokens: 1100 }; // 300 * $5/M + 1100 * $30/M = $0.0345, the "image ~ $0.035 medium"
export const TEXT_USAGE = { input_tokens: 1800, output_tokens: 150 };
const ANIMAL = { subject: "animal", palette: ["teal", "amber"], shapes: ["spiral"], objects: ["lantern"], texture: "velvety" };

/** Image calls take imageS seconds, text calls textS; `failRate` of calls fail (half a content refusal, half a 500). */
export function fakeOpenAI({ sim, rng: r, prices, imageS = [20, 60], textS = [1.5, 2.5], failRate = 0.02 }) {
  const o = {
    images: 0,
    texts: 0,
    imageFailures: 0,
    textFailures: 0,
    usd: 0, // what the answered calls cost at `prices` (a refused or failed call costs nothing)
    inFlight: 0,
    peakInFlight: 0,
    async post(path, req) {
      const image = path === "images/generations" || path === "images/edits";
      image ? o.images++ : o.texts++;
      o.inFlight++;
      o.peakInFlight = Math.max(o.peakInFlight, o.inFlight);
      try {
        await sim.sleep(r.between(...(image ? imageS : textS)));
        if (r.chance(failRate)) {
          image ? o.imageFailures++ : o.textFailures++;
          if (r.chance(0.5)) throw Object.assign(new Error("OpenAI refused the request"), { refused: true });
          throw new Error("OpenAI answered 500");
        }
        const usage = image ? IMAGE_USAGE : TEXT_USAGE;
        o.usd += (usage.input_tokens * (image ? prices.image_in : prices.text_in) + usage.output_tokens * (image ? prices.image_out : prices.text_out)) / 1e6;
        if (image) return { created: 1, data: [{ b64_json: PNG_BYTES.toString("base64") }], usage };
        const name = req.text?.format?.name;
        const out = name === "motifs" ? JSON.stringify(ANIMAL) : name === "themes" ? JSON.stringify({ themes: ["harbor lights", "night trams"] }) : "A quiet room.";
        return { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: out }] }], usage };
      } finally {
        o.inFlight--;
      }
    },
  };
  return o;
}

// --- Lambda --------------------------------------------------------------------

/**
 * The function: `limit` reserved concurrent executions, shared by function URL
 * requests and worker (async self-invoke) events.
 *  - An HTTP request over the limit is answered 429 at once (the function URL's
 *    throttle), with the x-amzn-errortype header Lambda sets.
 *  - A worker event over the limit is queued and retried after retryS seconds
 *    (a uniform draw: Lambda's own backoff for throttled async events), for up
 *    to giveUpS (6 hours), then dropped. It is never lost before that.
 *  - workerCap (default none) models a platform-side cap on concurrent AI workers (NOT in the platform today):
 *    a worker over the cap waits and is retried like a throttled one, so the other slots stay free for requests.
 *  - A request holds its slot for the handler's own (modelled) time plus one
 *    flat service time. A worker holds it for its whole run.
 */
export class FakeLambda {
  constructor({ sim, rng: r, limit, handler, baseServiceS = [0.02, 0.06], retryS = [60, 120], giveUpS = 6 * 3600, invokeApiS = 0.03, workerCap = Infinity }) {
    Object.assign(this, { sim, r, limit, handler, baseServiceS, retryS, giveUpS, invokeApiS, workerCap });
    this.inFlight = 0;
    this.httpInFlight = 0;
    this.workerInFlight = 0;
    this.peak = 0;
    this.peakHttp = 0;
    this.peakWorkers = 0;
    this.saturatedS = 0; // seconds with every slot busy
    this.lastT = 0;
    this.http = { attempts: 0, throttled: 0 };
    this.workers = { invoked: 0, started: 0, throttledAttempts: 0, dropped: 0, finished: 0, delaysS: [], runS: [], deliveries: new Map(), };
    this.timeline = new Map(); // minute -> { attempts, throttled }
  }

  #tick() {
    if (this.inFlight >= this.limit) this.saturatedS += this.sim.t - this.lastT;
    this.lastT = this.sim.t;
  }

  #enter(kind) {
    this.#tick();
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    if (kind === "http") this.peakHttp = Math.max(this.peakHttp, ++this.httpInFlight);
    else this.peakWorkers = Math.max(this.peakWorkers, ++this.workerInFlight);
  }

  #leave(kind) {
    this.#tick();
    this.inFlight--;
    kind === "http" ? this.httpInFlight-- : this.workerInFlight--;
  }

  /** A function URL event in, a function URL result out. */
  async invokeUrl(event) {
    this.http.attempts++;
    const minute = Math.floor(this.sim.t / 60);
    const bucket = this.timeline.get(minute) ?? { attempts: 0, throttled: 0 };
    this.timeline.set(minute, bucket);
    bucket.attempts++;
    if (this.inFlight >= this.limit) {
      this.http.throttled++;
      bucket.throttled++;
      return { statusCode: 429, headers: { "x-amzn-errortype": "TooManyRequestsException" }, body: '{"Message":"Rate Exceeded."}', isBase64Encoded: false, throttled: true };
    }
    this.#enter("http");
    try {
      const res = await this.handler(event);
      await this.sim.sleep(this.r.between(...this.baseServiceS));
      return res;
    } finally {
      this.#leave("http");
    }
  }

  /** The platform's lambda.invokeSelf: an async ("Event") invoke, answered as soon as it is queued. */
  async invokeSelf(payload) {
    const rec = { payload, at: this.sim.t };
    this.workers.invoked++;
    this.workers.deliveries.set(payload.job, 0);
    await this.sim.sleep(this.invokeApiS);
    this.#attempt(rec);
  }

  #attempt(rec) {
    if (this.sim.t - rec.at > this.giveUpS) {
      this.workers.dropped++;
      return;
    }
    if (this.inFlight >= this.limit || this.workerInFlight >= this.workerCap) {
      this.workers.throttledAttempts++;
      this.sim.after(this.r.between(...this.retryS), () => this.#attempt(rec));
      return;
    }
    this.workers.deliveries.set(rec.payload.job, this.workers.deliveries.get(rec.payload.job) + 1);
    this.workers.started++;
    this.workers.delaysS.push(this.sim.t - rec.at);
    this.#enter("worker");
    const started = this.sim.t;
    Promise.resolve(this.handler(rec.payload)).finally(() => {
      this.workers.finished++;
      this.workers.runS.push(this.sim.t - started);
      this.#leave("worker");
    });
  }

  /** Worker events still waiting for a slot. */
  get queued() {
    return this.workers.invoked - this.workers.started - this.workers.dropped;
  }
}
