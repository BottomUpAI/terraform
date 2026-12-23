// Test stand-ins for the platform's dependencies. None of them needs the AWS
// SDK or the network. The SSM and S3 fakes have the same small interfaces as
// the adapters in src/handler.mjs: ssm.getParameter(name) -> string,
// s3.getObject(bucket, key) -> Buffer, s3.deleteObject(bucket, key) and
// s3.listObjects(bucket, prefix) -> [key], all throwing on any failure. s3.getObjectLimited(bucket, key,
// {maxBytes, signal}) -> Buffer is the size-limited read of an audience file.
import { readFileSync } from "node:fs";
import { memoryDb } from "../src/db.mjs";
import { createPlatform, playerPk, sessionPk } from "../src/app.mjs";

export const DOMAIN = "build.bitterbridge.net";
export const BUCKET = "apps.build.bitterbridge.net";
export const ORIGIN_SECRET = "test-origin-secret-0123456789";
export const APP = "night-shift";
// Obviously fake DIDs: did:plc: and 24 of a-z, 2-7.
export const DID_A = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
export const DID_B = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";

export const ENV = {
  TABLE: "apps-platform",
  BUCKET,
  DOMAIN,
  CONFIG_PARAM: "/apps/config",
  ORIGIN_SECRET_PARAM: "/apps/origin-secret",
  OPENAI_KEY_PARAM: "/apps/openai-api-key",
  REF_SECRET_PARAM: "/apps/ref-secret",
  KEYS_PREFIX: "/apps/keys/",
  IMAGE_MODEL: "image-model-test",
  IMAGE_QUALITY: "medium",
  TEXT_MODEL: "text-model-test",
  // The prices in apps.tf, dollars per million tokens.
  PRICES: JSON.stringify({ text_in: 0.1, text_out: 0.5, image_in: 5, image_out: 30 }),
};

export const NIGHT_SHIFT_MANIFEST = readFileSync(new URL("./fixtures/manifests/case-1-valid.json", import.meta.url));

export function fixedClock(t = 1_800_000_000) {
  let now = t;
  return { now: () => now, set: (s) => { now = s; }, advance: (s) => { now += s; } };
}

// params: { name: string }. A name that is missing, or whose value is an Error, throws.
export function fakeSsm(params = {}) {
  const ssm = {
    params: { ...params },
    calls: 0,
    async getParameter(name) {
      ssm.calls++;
      const v = ssm.params[name];
      if (v instanceof Error) throw v;
      if (typeof v !== "string") throw Object.assign(new Error("parameter not found"), { name: "ParameterNotFound" });
      return v;
    },
    // Like SSM PutParameter: with overwrite false, an existing name throws ParameterAlreadyExists.
    puts: [],
    async putParameter(name, value, { overwrite = false } = {}) {
      ssm.calls++;
      if (!overwrite && typeof ssm.params[name] === "string") {
        throw Object.assign(new Error("parameter already exists"), { name: "ParameterAlreadyExists" });
      }
      ssm.params[name] = value;
      ssm.puts.push(name);
    },
  };
  return ssm;
}

// objects: { "<bucket>/<key>": Buffer | string }. A missing object, or an Error, throws.
// putObject and copyObject (onto itself) record what they did in `puts` and `copies`.
export function fakeS3(objects = {}) {
  const s3 = {
    objects: { ...objects },
    calls: 0,
    async getObject(bucket, key) {
      s3.calls++;
      const v = s3.objects[`${bucket}/${key}`];
      if (v instanceof Error) throw v;
      if (v === undefined) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
      return Buffer.from(v);
    },
    // The size-limited read audience files use (handler.mjs): a missing object throws NoSuchKey, an Error value
    // throws it, a bigger object than maxBytes throws { reason: "too_big" }, and a key in `hang` never answers
    // until the signal aborts (a stuck read).
    hang: new Set(),
    async getObjectLimited(bucket, key, { maxBytes, signal } = {}) {
      s3.calls++;
      const k = `${bucket}/${key}`;
      if (s3.hang.has(k)) {
        // (AbortSignal.timeout's timer doesn't keep the event loop alive, so this keeps it for the test.)
        const keep = setInterval(() => {}, 1000);
        await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true })).finally(() => clearInterval(keep));
      }
      const v = s3.objects[k];
      if (v instanceof Error) throw v;
      if (v === undefined) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
      const b = Buffer.from(v);
      if (b.length > maxBytes) throw Object.assign(new Error("object too big"), { reason: "too_big" });
      return b;
    },
    // Like S3, deleting a missing object succeeds.
    async deleteObject(bucket, key) {
      s3.calls++;
      const v = s3.objects[`${bucket}/${key}`];
      if (v instanceof Error) throw v;
      delete s3.objects[`${bucket}/${key}`];
    },
    puts: [],
    async putObject(bucket, key, body, contentType) {
      s3.calls++;
      if (s3.objects[`${bucket}/${key}`] instanceof Error) throw s3.objects[`${bucket}/${key}`];
      s3.objects[`${bucket}/${key}`] = Buffer.from(body);
      s3.puts.push({ key, contentType });
    },
    // Every key under the prefix, as S3's ListObjectsV2 pages would give them all.
    async listObjects(bucket, prefix) {
      s3.calls++;
      if (s3.listError) throw s3.listError;
      return Object.keys(s3.objects).filter((k) => k.startsWith(`${bucket}/${prefix}`)).map((k) => k.slice(bucket.length + 1)).sort();
    },
    copies: [],
    async copyObject(bucket, key) {
      s3.calls++;
      const v = s3.objects[`${bucket}/${key}`];
      if (v instanceof Error) throw v;
      if (v === undefined) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
      s3.copies.push(key);
    },
  };
  return s3;
}

export function testConfig(over = {}) {
  return {
    platform_enabled: true,
    apps: {
      [APP]: { enabled: true, allowlist_dids: [DID_A, DID_B], caps: { ai_usd_per_app_month: 10, ai_usd_per_player_day: 1 } },
    },
    ceilings: { month_usd: 50, app_month_usd: 45, player_day_usd: 5, images_per_player_day: 20, texts_per_player_day: 40 },
    ...over,
  };
}

// A platform on fakes: night-shift is registered, enabled and configured.
// `create` is createPlatform from src (the default) or from the bundle.
// `bsky` is the public AppView, `repos` the player's own records (closeness), `oauth` the OAuth client factory and `handles`
// the handle resolver, `openai` the OpenAI client, `lambda` the self-invoker and
// `avatars` the avatar reader (fakes from the test), null by default. `makeDb`
// builds the Db from the clock (memoryDb by default).
export function testPlatform({ makeDb = (clock) => memoryDb({ clock }), config = testConfig(), manifest = NIGHT_SHIFT_MANIFEST, env = ENV, create = createPlatform, bsky = null, repos = null, oauth = null, handles = null, openai = null, lambda = null, avatars = null } = {}) {
  const clock = fixedClock();
  const db = makeDb(clock);
  const ssm = fakeSsm({
    [ENV.CONFIG_PARAM]: typeof config === "string" ? config : JSON.stringify(config),
    [ENV.ORIGIN_SECRET_PARAM]: ORIGIN_SECRET,
  });
  const s3 = fakeS3(manifest === null ? {} : { [`${BUCKET}/registry/${APP}.json`]: manifest });
  const deps = { db, s3, ssm, lambda, openai, avatars, bsky, repos, oauth, handles, clock, random: null, env };
  return { platform: create(deps), deps, ...deps };
}

// A request as CloudFront forwards it for night-shift: origin secret and app set.
export function request({ method = "GET", path = "/_platform/v1/me", query = {}, headers = {}, cookies = {}, body = "", ip = "192.0.2.10" } = {}) {
  return {
    method,
    path,
    query,
    headers: { "x-origin-verify": ORIGIN_SECRET, "x-akmon-app": APP, ...headers },
    cookies,
    body: Buffer.from(body),
    ip,
  };
}

// Headers a page on night-shift sends with a state-changing call.
export const SAME_SITE = { origin: `https://${APP}.${DOMAIN}`, "x-platform": "1" };

// Stores a session the way the sign-in callback does (the session, and its
// pointer in the player's partition); returns the cookie jar.
export async function signIn(db, clock, { cookie = "cookie-value-1", app = APP, did = DID_A, handle = "player-a.test", ttl = 7 * 86400 } = {}) {
  await db.put({ pk: playerPk(app, did), sk: sessionPk(cookie), expires_at: clock.now() + ttl });
  await db.put({ pk: sessionPk(cookie), sk: "session", app, did, handle, expires_at: clock.now() + ttl });
  return { "__Host-akmon_session": cookie };
}

// The player's PDS, standing in for deps.repos (closeness.mjs): a DID
// document, then listRecords over `records` ({ collection: [value] }, newest
// first) in pages of `limit` with a numeric cursor. `answer(url, signal)`, when
// it returns something, answers instead (a hang, a throw, a malformed page).
// Records every URL asked for.
export const PDS = "https://pds.example.com";
export const didDoc = (did, endpoint = PDS, over = {}) => ({
  id: did,
  service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: endpoint }],
  ...over,
});
export function fakeRepos({ did = DID_A, doc = didDoc(did), records = {}, answer } = {}) {
  const r = {
    calls: [],
    signals: [],
    pages: (collection) => r.calls.filter((u) => u.searchParams.get("collection") === collection).length,
    async get(url, { signal } = {}) {
      const u = new URL(url);
      r.calls.push(u);
      r.signals.push(signal);
      if (answer) {
        const a = await answer(u, signal);
        if (a !== undefined) return a;
      }
      if (u.pathname !== "/xrpc/com.atproto.repo.listRecords") return doc;
      const collection = u.searchParams.get("collection");
      const all = records[collection] ?? [];
      const start = Number(u.searchParams.get("cursor") ?? 0);
      const limit = Number(u.searchParams.get("limit"));
      const slice = all.slice(start, start + limit).map((value, i) => ({ uri: `at://${did}/${collection}/${start + i}`, cid: "bafy", value }));
      return { records: slice, ...(start + limit < all.length ? { cursor: String(start + limit) } : {}) };
    },
  };
  return r;
}
