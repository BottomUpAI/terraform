// Login: the per-app confidential client's documents, the signing key, the
// DID allowlist, the one-time mutes and blocks, the session cookie, /me and
// logout. OAuth, handle resolution and Bluesky are fakes; nothing here touches
// the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { playerPk, sessionPk } from "../src/app.mjs";
import { CALLBACK_DEADLINE_MS, SCOPE, boundFetch, clientMetadata } from "../src/auth.mjs";
import { MOOTS_SK } from "../src/bsky.mjs";
import { getOrCreateKey } from "../src/keys.mjs";
import { APP, DID_A, DID_B, DOMAIN, ENV, SAME_SITE, fakeSsm, request, signIn, testConfig, testPlatform } from "./fakes.mjs";

const ORIGIN = `https://${APP}.${DOMAIN}`;
const REF_SECRET = "test-ref-secret-0123456789";
const DID_C = "did:plc:cccccccccccccccccccccccc"; // never invited
const LOGIN = "/_platform/v1/auth/login";
const CALLBACK = "/_platform/v1/auth/callback";
const body = (res) => JSON.parse(res.body);
const quietly = (t) => t.mock.method(console, "log", () => {});

function fakeDid(n) {
  let s = "";
  for (let i = 0, x = n; i < 24; i++, x = Math.floor(x / 26)) s = String.fromCharCode(97 + (x % 26)) + s;
  return `did:plc:${s}`;
}

// Handles the fake resolver knows.
const HANDLES = { "player-a.test": DID_A, "player-b.test": DID_B, "stranger.test": DID_C };
function fakeHandles(map = HANDLES) {
  const h = {
    calls: [],
    async resolve(handle) {
      h.calls.push(handle);
      return Object.hasOwn(map, handle) ? map[handle] : null;
    },
  };
  return h;
}

// The public AppView: the player's follows and followers, and profiles.
function fakeAppView({ follows = [], followers = [], profiles = [] } = {}) {
  const page = (all, params, key) => {
    const start = Number(params.cursor ?? 0);
    const slice = all.slice(start, start + Number(params.limit)).map((did) => ({ did }));
    const next = start + Number(params.limit) < all.length ? String(start + Number(params.limit)) : undefined;
    return { [key]: slice, ...(next ? { cursor: next } : {}) };
  };
  return {
    async get(nsid, params) {
      if (nsid === "app.bsky.graph.getFollows") return page(follows, params, "follows");
      if (nsid === "app.bsky.graph.getFollowers") return page(followers, params, "followers");
      if (nsid === "app.bsky.actor.getProfiles") return { profiles: profiles.filter((p) => params.actors.includes(p.did)) };
      throw new Error(`unexpected ${nsid}`);
    },
  };
}

// The OAuth client factory, standing in for NodeOAuthClient: authorize writes
// state through the state store, callback reads and deletes it and writes the
// oauth session through the session store, and signOut deletes it. `did` is
// who signs in at Bluesky. `appView` answers the authenticated calls.
function fakeOAuth({ did = DID_A, mutes = [], profiles = [] } = {}) {
  const o = {
    did,
    signOuts: 0,
    authorized: [],
    authCalls: [],
    clients: [],
    client({ app, metadata, key, stateStore, sessionStore }) {
      o.clients.push({ app, metadata, key });
      return {
        async authorize(input, { scope, state }) {
          const st = `state-${o.authorized.length + 1}`;
          await stateStore.set(st, { iss: "https://pds.test", appState: state, verifier: "v", dpopJwk: { kty: "EC" } });
          o.authorized.push({ input, scope, state });
          return `https://pds.test/oauth/authorize?client_id=${encodeURIComponent(metadata.client_id)}&request_uri=urn:x:${st}`;
        },
        async callback(params) {
          const st = params.get("state");
          const saved = st ? await stateStore.get(st) : undefined;
          if (!saved) throw new Error("unknown state");
          await stateStore.del(st);
          const signedIn = o.did;
          await sessionStore.set(signedIn, { dpopJwk: { kty: "EC" }, tokenSet: { sub: signedIn, access_token: "at" } });
          return {
            did: signedIn,
            state: saved.appState ?? null,
            session: {
              async get(nsid, p) {
                o.authCalls.push({ nsid, params: p });
                if (nsid === "app.bsky.graph.getMutes") {
                  const start = Number(p.cursor ?? 0);
                  const slice = mutes.slice(start, start + Number(p.limit)).map((m) => ({ did: m }));
                  const next = start + Number(p.limit) < mutes.length ? String(start + Number(p.limit)) : undefined;
                  return { mutes: slice, ...(next ? { cursor: next } : {}) };
                }
                if (nsid === "app.bsky.actor.getProfiles") return { profiles: profiles.filter((x) => p.actors.includes(x.did)) };
                throw new Error(`unexpected ${nsid}`);
              },
              async signOut() {
                o.signOuts++;
                await sessionStore.del(signedIn);
              },
            },
          };
        },
      };
    },
  };
  return o;
}

// A platform where night-shift has DID_A and DID_B invited, with fakes for all of Bluesky.
function authPlatform({ config, manifest, oauth = fakeOAuth(), handles = fakeHandles(), appView = fakeAppView() } = {}) {
  const p = testPlatform({ config, manifest, oauth, handles, bsky: appView });
  p.ssm.params[ENV.REF_SECRET_PARAM] = REF_SECRET;
  return { ...p, oauth, handles };
}

// Every write the Db takes, by key, so a test can count what is stored.
function recordWrites(db) {
  const keys = new Set();
  const put = db.put.bind(db);
  const add = db.addWithCaps.bind(db);
  db.put = async (item, opts) => {
    keys.add(`${item.pk}|${item.sk}`);
    return put(item, opts);
  };
  db.addWithCaps = async (ops) => {
    for (const op of ops) keys.add(`${op.pk}|${op.sk}`);
    return add(ops);
  };
  return keys;
}

async function login(platform, handle = "player-a.test") {
  return platform.handle(request({ path: LOGIN, query: { handle } }));
}

// Login, then the callback with the state the fake put in the authorize URL.
async function loginAndCallback(p, handle = "player-a.test") {
  const r = await login(p.platform, handle);
  assert.equal(r.status, 302, "login redirects");
  const state = `state-${p.oauth.authorized.length}`;
  return p.platform.handle(request({ path: CALLBACK, query: { state, code: "c", iss: "https://pds.test" } }));
}

const sessionCookie = (res) => {
  const c = (res.cookies ?? []).find((x) => x.startsWith("__Host-akmon_session="));
  return c ? c.slice("__Host-akmon_session=".length).split(";")[0] : null;
};

// --- The client documents and the key ----------------------------------------------

test("client metadata names the app and its redirect", async (t) => {
  quietly(t);
  const p = authPlatform();
  const r = await p.platform.handle(request({ path: "/_platform/oauth/client-metadata.json" }));
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/json");
  const m = body(r);
  assert.equal(m.client_id, `${ORIGIN}/_platform/oauth/client-metadata.json`);
  assert.equal(m.client_name, "Night Shift");
  assert.deepEqual(m.redirect_uris, [`${ORIGIN}/_platform/v1/auth/callback`]);
  assert.equal(m.token_endpoint_auth_method, "private_key_jwt");
  assert.equal(m.token_endpoint_auth_signing_alg, "ES256");
  assert.equal(m.jwks_uri, `${ORIGIN}/_platform/oauth/jwks.json`);
  assert.equal(m.dpop_bound_access_tokens, true);
  assert.equal(m.application_type, "web");
  assert.deepEqual(m.grant_types, ["authorization_code"]);
  assert.deepEqual(m.response_types, ["code"]);
  assert.equal(m.scope, SCOPE);
  assert.equal(
    SCOPE,
    "atproto rpc:app.bsky.graph.getMutes?aud=did:web:api.bsky.app%23bsky_appview rpc:app.bsky.actor.getProfiles?aud=did:web:api.bsky.app%23bsky_appview",
  );
  // The same document the OAuth client is built from.
  assert.deepEqual(m, clientMetadata(APP, DOMAIN, "Night Shift"));
});

test("jwks has no private part", async (t) => {
  quietly(t);
  const p = authPlatform();
  const r = await p.platform.handle(request({ path: "/_platform/oauth/jwks.json" }));
  assert.equal(r.status, 200);
  const { keys } = body(r);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].kty, "EC");
  assert.equal(keys[0].crv, "P-256");
  assert.equal(typeof keys[0].kid, "string");
  assert.equal(keys[0].d, undefined);
  assert.ok(!r.body.includes('"d"'));
  // The key was made once, as a private JWK, under the app's own name.
  assert.deepEqual(p.ssm.puts, [`${ENV.KEYS_PREFIX}${APP}`]);
  assert.equal(typeof JSON.parse(p.ssm.params[`${ENV.KEYS_PREFIX}${APP}`]).d, "string");
  // Served again from the same key.
  const again = body(await p.platform.handle(request({ path: "/_platform/oauth/jwks.json" })));
  assert.equal(again.keys[0].kid, keys[0].kid);
  assert.equal(p.ssm.puts.length, 1);
});

test("key made once under a race", async () => {
  const ssm = fakeSsm();
  const name = "/apps/keys/race-app";
  const [a, b] = await Promise.all([getOrCreateKey(ssm, name), getOrCreateKey(ssm, name)]);
  assert.equal(ssm.puts.length, 1, "one PutParameter succeeded");
  assert.equal(typeof a.kid, "string");
  assert.equal(a.kid, b.kid);
  assert.deepEqual(a.publicJwk, b.publicJwk);
  // A later caller (another Lambda) reads the same key.
  const c = await getOrCreateKey(fakeSsm(ssm.params), name);
  assert.equal(c.kid, a.kid);
});

test("metadata for a manifest without auth is 404", async (t) => {
  quietly(t);
  // No app.json: a static site, which has no login.
  const p = authPlatform({ manifest: null });
  for (const path of ["/_platform/oauth/client-metadata.json", "/_platform/oauth/jwks.json", LOGIN, CALLBACK]) {
    assert.equal((await p.platform.handle(request({ path, query: { handle: "player-a.test" } }))).status, 404, path);
  }
  assert.equal(p.ssm.puts.length, 0, "no key made");
  // A registered manifest whose uses leave out auth.
  const { authRoutes } = await import("../src/auth.mjs");
  const deps = authPlatform().deps;
  for (const [, path, fn] of authRoutes) {
    const r = await fn({ app: APP, path, query: { handle: "player-a.test" }, manifest: { platform: 1, title: "x", uses: ["store"] }, settings: { allowlist: new Set([DID_A]) } }, deps);
    assert.equal(r.status, 404, path);
  }
});

// --- Login ------------------------------------------------------------------------

test("not invited is 403 and writes nothing", async (t) => {
  quietly(t);
  const p = authPlatform();
  // A first request makes this minute's login counter for the IP.
  assert.equal((await login(p.platform, "nobody.test")).status, 400);
  const writes = recordWrites(p.db);
  const r = await login(p.platform, "stranger.test");
  assert.equal(r.status, 403);
  assert.deepEqual(body(r), { error: "not invited" });
  // Only the IP counter was touched; it already existed.
  assert.ok([...writes].every((k) => k.startsWith("rate#ip#")), [...writes].join(","));
  assert.equal(writes.size, 1);
  assert.equal(p.oauth.authorized.length, 0, "no authorization started");
  assert.equal(p.oauth.clients.length, 0);
  assert.equal(p.ssm.puts.length, 0, "no key made");
  assert.deepEqual(p.handles.calls, ["nobody.test", "stranger.test"]);
});

test("unresolvable handle is 400", async (t) => {
  quietly(t);
  const p = authPlatform();
  for (const handle of ["nobody.test", "not a handle", "", "-bad-.test", "x".repeat(300) + ".test"]) {
    const r = await login(p.platform, handle);
    assert.equal(r.status, 400, handle);
    assert.deepEqual(body(r), { error: "couldn't find that handle" });
  }
  assert.equal((await p.platform.handle(request({ path: LOGIN }))).status, 400, "no handle");
  // Only well-formed handles reach the resolver.
  assert.deepEqual(p.handles.calls, ["nobody.test"]);
  // A resolver that fails is the same answer, and nothing is stored.
  p.handles.resolve = async () => {
    throw new Error("dns down");
  };
  assert.equal((await login(p.platform)).status, 400);
  assert.equal(p.oauth.authorized.length, 0);
});

test("login sends an invited player to Bluesky with the scope", async (t) => {
  quietly(t);
  const p = authPlatform();
  const r = await login(p.platform, "@Player-A.test");
  assert.equal(r.status, 302);
  assert.ok(r.headers.location.startsWith("https://pds.test/oauth/authorize?"));
  // Authorized by DID, with the handle carried as app state.
  assert.deepEqual(p.oauth.authorized, [{ input: DID_A, scope: SCOPE, state: JSON.stringify({ did: DID_A, handle: "player-a.test" }) }]);
  assert.equal(p.oauth.clients[0].app, APP);
  assert.deepEqual(p.oauth.clients[0].metadata, clientMetadata(APP, DOMAIN, "Night Shift"));
  // The state is in the Db, for 10 minutes.
  const st = await p.db.get("oauth#state#state-1", `app#${APP}`);
  assert.ok(st);
  assert.equal(st.expires_at, p.clock.now() + 600);
});

// --- Callback ---------------------------------------------------------------------

test("callback rechecks the DID", async (t) => {
  quietly(t);
  const p = authPlatform();
  const r = await login(p.platform);
  assert.equal(r.status, 302);
  // DID_A is taken off the allowlist between login and callback.
  p.ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_B] } } }));
  p.clock.advance(61); // past the config cache
  const cb = await p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" } }));
  assert.equal(cb.status, 403);
  assert.deepEqual(body(cb), { error: "not invited" });
  assert.equal(sessionCookie(cb), null);
  assert.equal(await p.db.get(playerPk(APP, DID_A), "account"), null);
  assert.equal(p.oauth.signOuts, 1, "the token is still signed out");
  assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null);

  // Someone else signing in at Bluesky than the handle named is checked by their own DID.
  const q = authPlatform({ oauth: fakeOAuth({ did: DID_C }) });
  const cb2 = await loginAndCallback(q);
  assert.equal(cb2.status, 403);
  assert.equal(sessionCookie(cb2), null);
});

test("handle change still admitted by DID", async (t) => {
  quietly(t);
  // DID_A now goes by a new handle; the allowlist names only DIDs.
  const p = authPlatform({ handles: fakeHandles({ "renamed-a.test": DID_A, "player-a.test": DID_C }) });
  const cb = await loginAndCallback(p, "renamed-a.test");
  assert.equal(cb.status, 302);
  assert.ok(sessionCookie(cb));
  const me = body(await p.platform.handle(request({ cookies: { "__Host-akmon_session": sessionCookie(cb) } })));
  assert.equal(me.did, DID_A);
  assert.equal(me.handle, "renamed-a.test");
  // The old handle, now someone else's, is not let in.
  assert.equal((await login(p.platform, "player-a.test")).status, 403);
});

test("cookie is __Host- HttpOnly Secure Lax with no Domain", async (t) => {
  quietly(t);
  const p = authPlatform();
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.location, "/");
  assert.equal(cb.cookies.length, 1);
  const c = cb.cookies[0];
  const [pair, ...attrs] = c.split(";").map((s) => s.trim());
  assert.ok(pair.startsWith("__Host-akmon_session="));
  const value = pair.slice("__Host-akmon_session=".length);
  assert.match(value, /^[A-Za-z0-9_-]{43}$/);
  const lower = attrs.map((a) => a.toLowerCase());
  assert.ok(lower.includes("httponly"));
  assert.ok(lower.includes("secure"));
  assert.ok(lower.includes("samesite=lax"));
  assert.ok(lower.includes("path=/"));
  assert.ok(lower.includes(`max-age=${7 * 86400}`));
  assert.ok(!lower.some((a) => a.startsWith("domain")));
  // The session is stored under the cookie's hash, for 7 days, never the cookie itself.
  const s = await p.db.get(sessionPk(value), "session");
  assert.deepEqual({ ...s }, { pk: sessionPk(value), sk: "session", app: APP, did: DID_A, handle: "player-a.test", expires_at: p.clock.now() + 7 * 86400 });
  // With a pointer in the player's partition, so DELETE /me finds every session.
  assert.deepEqual(await p.db.get(playerPk(APP, DID_A), sessionPk(value)), { pk: playerPk(APP, DID_A), sk: sessionPk(value), expires_at: p.clock.now() + 7 * 86400 });
});

test("token is signed out after callback", async (t) => {
  quietly(t);
  const follows = [1, 2, 3, 4].map(fakeDid);
  const profiles = [1, 2, 3, 4].map((n) => ({ did: fakeDid(n), handle: `moot-${n}.test`, displayName: `Moot ${n}`, viewer: n === 4 ? { blockedBy: true } : {} }));
  const oauth = fakeOAuth({ mutes: [fakeDid(2)], profiles });
  const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 302);
  assert.equal(oauth.signOuts, 1);
  assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null, "no oauth session item left");
  assert.equal(await p.db.get("oauth#state#state-1", `app#${APP}`), null, "no state left");
  // Mutes and blocks were used once: the moot list leaves out the muted and the blocking.
  const moots = (await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots;
  assert.deepEqual(moots.map((m) => m.did), [fakeDid(1), fakeDid(3)]);
  assert.ok(!JSON.stringify(await p.db.get(playerPk(APP, DID_A), "account")).includes(fakeDid(2)));
  // Every authenticated call was one the scope allows.
  assert.ok(oauth.authCalls.every((c) => ["app.bsky.graph.getMutes", "app.bsky.actor.getProfiles"].includes(c.nsid)));
});

test("callback fetches every candidate's profile 25 at a time and every page of mutes", async (t) => {
  quietly(t);
  const follows = Array.from({ length: 130 }, (_, i) => fakeDid(i + 1));
  const muted = Array.from({ length: 250 }, (_, i) => fakeDid(1000 + i)).concat([fakeDid(1)]);
  const profiles = follows.map((d, i) => ({ did: d, handle: `m-${i}.test`, viewer: {} }));
  const oauth = fakeOAuth({ mutes: muted, profiles });
  const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
  assert.equal((await loginAndCallback(p)).status, 302);
  const profileCalls = oauth.authCalls.filter((c) => c.nsid === "app.bsky.actor.getProfiles");
  assert.equal(profileCalls.length, 6);
  assert.ok(profileCalls.every((c) => c.params.actors.length <= 25));
  assert.deepEqual(profileCalls.flatMap((c) => c.params.actors), follows);
  assert.equal(oauth.authCalls.filter((c) => c.nsid === "app.bsky.graph.getMutes").length, 3);
  const moots = (await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots;
  assert.equal(moots.length, 50);
  assert.ok(!moots.some((m) => m.did === fakeDid(1)), "a muted moot on the last page is left out");
});

test("a failed Bluesky read at callback is 503 with no session", async (t) => {
  quietly(t);
  for (const breakIt of [
    (p) => (p.deps.bsky.get = async () => { throw new Error("appview down"); }),
    (p) => delete p.ssm.params[ENV.REF_SECRET_PARAM],
    (p) => (p.oauth.failAuth = true),
  ]) {
    const oauth = fakeOAuth();
    const p = authPlatform({ oauth });
    breakIt(p);
    if (oauth.failAuth) {
      const client = oauth.client.bind(oauth);
      oauth.client = (o) => {
        const c = client(o);
        const cb = c.callback;
        c.callback = async (params) => {
          const r = await cb(params);
          r.session.get = async () => {
            throw new Error("pds down");
          };
          return r;
        };
        return c;
      };
    }
    const cb = await loginAndCallback(p);
    assert.equal(cb.status, 503);
    assert.equal(sessionCookie(cb), null);
    assert.equal(await p.db.get(playerPk(APP, DID_A), "account"), null);
    assert.equal(oauth.signOuts, 1);
    assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null);
  }
});

test("a moot muted or blocked only in the player's own view is left out", async (t) => {
  quietly(t);
  const follows = [1, 2, 3, 4, 5].map(fakeDid);
  const list = { uri: "at://did:plc:listownerxxxxxxxxxxxxxxxx/app.bsky.graph.list/1", name: "a list" };
  const viewers = [{}, { muted: true }, { mutedByList: list }, { blockingByList: list }, {}];
  const profiles = follows.map((d, i) => ({ did: d, handle: `moot-${i + 1}.test`, viewer: viewers[i] }));
  // getMutes names none of them: list mutes are not in it.
  const oauth = fakeOAuth({ mutes: [], profiles });
  const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
  assert.equal((await loginAndCallback(p)).status, 302);
  const moots = (await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots;
  assert.deepEqual(moots.map((m) => m.did), [fakeDid(1), fakeDid(5)]);
});

test("more mutes than the page limit is 503 with no session", async (t) => {
  quietly(t);
  const follows = [fakeDid(1)];
  const profiles = [{ did: fakeDid(1), handle: "moot-1.test", viewer: {} }];
  // Exactly 20 pages is read in full.
  const full = fakeOAuth({ mutes: Array.from({ length: 2000 }, (_, i) => fakeDid(1000 + i)), profiles });
  const ok = authPlatform({ oauth: full, appView: fakeAppView({ follows, followers: follows }) });
  assert.equal((await loginAndCallback(ok)).status, 302);
  assert.equal(full.authCalls.filter((c) => c.nsid === "app.bsky.graph.getMutes").length, 20);
  // One more, and page 20 still has a cursor: fail closed.
  const over = fakeOAuth({ mutes: Array.from({ length: 2001 }, (_, i) => fakeDid(1000 + i)), profiles });
  const p = authPlatform({ oauth: over, appView: fakeAppView({ follows, followers: follows }) });
  const writes = recordWrites(p.db);
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 503);
  assert.equal(sessionCookie(cb), null);
  assert.ok(![...writes].some((k) => k.startsWith("session#")), "no session written");
  assert.equal(await p.db.get(playerPk(APP, DID_A), MOOTS_SK), null);
  assert.equal(over.signOuts, 1);
  assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null);
});

// Waits on `signal` (which must be given), and says when it started waiting.
function waiter() {
  let reached;
  const w = { reached: new Promise((r) => (reached = r)), signals: [] };
  w.wait = (signal) => {
    assert.ok(signal instanceof AbortSignal, "the deadline's signal is passed");
    w.signals.push(signal);
    reached();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  return w;
}

test("a callback past its deadline is 503 and writes no session", async (t) => {
  quietly(t);
  const follows = [fakeDid(1)];
  const profiles = [{ did: fakeDid(1), handle: "moot-1.test", viewer: {} }];
  const cases = {
    // An authenticated read that hangs, cut off by the signal it was given.
    "authenticated read": (p, w) => {
      const client = p.oauth.client.bind(p.oauth);
      p.oauth.client = (o) => {
        const c = client(o);
        const cb = c.callback;
        c.callback = async (params) => {
          const r = await cb(params);
          r.session.get = (nsid, q, opts) => w.wait(opts?.signal);
          return r;
        };
        return c;
      };
    },
    // An AppView read that hangs.
    "AppView read": (p, w) => {
      p.deps.bsky.get = (nsid, q, opts) => w.wait(opts?.signal);
    },
    // The OAuth client's own fetches, which get the signal when it is built.
    "OAuth client": (p, w) => {
      const client = p.oauth.client.bind(p.oauth);
      p.oauth.client = (o) => {
        const c = client(o);
        const cb = c.callback;
        c.callback = async (params) => {
          await w.wait(o.signal);
          return cb(params);
        };
        return c;
      };
    },
    // A step that cannot be cut off, which ends after the deadline: checked after it.
    "slow step": (p, w) => {
      const client = p.oauth.client.bind(p.oauth);
      p.oauth.client = (o) => {
        const c = client(o);
        const cb = c.callback;
        c.callback = async (params) => {
          const r = await cb(params);
          w.signals.push(o.signal);
          await new Promise((res) => {
            setTimeout(res, CALLBACK_DEADLINE_MS + 1000);
            w.wait(new AbortController().signal);
          });
          return r;
        };
        return c;
      };
    },
  };
  for (const [name, breakIt] of Object.entries(cases)) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const oauth = fakeOAuth({ profiles });
    const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
    assert.equal((await login(p.platform)).status, 302);
    const w = waiter();
    breakIt(p, w);
    const writes = recordWrites(p.db);
    const pending = p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" } }));
    await w.reached;
    t.mock.timers.tick(CALLBACK_DEADLINE_MS - 1);
    assert.ok(!w.signals[0].aborted, `${name}: not before the deadline`);
    t.mock.timers.tick(1001);
    const cb = await pending;
    assert.equal(cb.status, 503, name);
    assert.equal(sessionCookie(cb), null, name);
    assert.ok(![...writes].some((k) => k.startsWith("session#") || k.endsWith("|account")), `${name}: ${[...writes].join(",")}`);
    assert.equal(await p.db.get(playerPk(APP, DID_A), "account"), null, name);
    assert.equal(oauth.signOuts, name === "OAuth client" ? 0 : 1, `${name}: signed out`);
    assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null, name);
    t.mock.timers.reset();
  }
});

test("the OAuth client's fetch obeys the deadline, then signOut's own bound", async () => {
  const seen = [];
  const inner = async (input, init) => {
    seen.push(init?.signal);
    return new Response("{}");
  };
  let bound;
  const f = boundFetch(inner, () => bound);
  await f("https://pds.test/x", { redirect: "error" });
  assert.equal(seen[0], undefined, "no bound, no signal added");
  const deadline = new AbortController();
  bound = deadline.signal;
  await f(new Request("https://pds.test/x"));
  await f("https://pds.test/x", { signal: new AbortController().signal });
  deadline.abort();
  assert.ok(seen[1].aborted && seen[2].aborted, "both follow the deadline");
  bound = new AbortController().signal;
  await f("https://pds.test/x");
  assert.ok(!seen[3].aborted, "a fresh bound for signOut");
});

test("a callback with an unknown or reused state is refused", async (t) => {
  quietly(t);
  const p = authPlatform();
  assert.equal((await p.platform.handle(request({ path: CALLBACK, query: { state: "made-up", code: "c" } }))).status, 400);
  const first = await loginAndCallback(p);
  assert.equal(first.status, 302);
  const replay = await p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" } }));
  assert.equal(replay.status, 400);
  assert.equal(sessionCookie(replay), null);
});

// --- Signed in --------------------------------------------------------------------

test("me returns the player and versions", async (t) => {
  quietly(t);
  const p = authPlatform({ appView: fakeAppView({ profiles: [{ did: DID_A, handle: "player-a.test", displayName: "Player A" }] }) });
  const cb = await loginAndCallback(p);
  const cookies = { "__Host-akmon_session": sessionCookie(cb) };
  const r = await p.platform.handle(request({ path: "/_platform/v1/me", cookies }));
  assert.equal(r.status, 200);
  assert.deepEqual(body(r), { did: DID_A, handle: "player-a.test", display_name: "Player A", store_version: 1, data_version: 0 });
  assert.equal((await p.platform.handle(request({ path: "/_platform/v1/me" }))).status, 401);
});

test("removed player's session is 401", async (t) => {
  quietly(t);
  const p = authPlatform();
  const cookies = await signIn(p.db, p.clock, { did: DID_B });
  assert.equal((await p.platform.handle(request({ cookies }))).status, 200);
  p.ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_A] } } }));
  p.clock.advance(61);
  assert.equal((await p.platform.handle(request({ cookies }))).status, 401);
  assert.equal((await p.platform.handle(request({ path: "/_platform/v1/bsky/moots", cookies }))).status, 401);
});

test("logout ends the session", async (t) => {
  quietly(t);
  const p = authPlatform();
  const cookies = await signIn(p.db, p.clock);
  assert.equal((await p.platform.handle(request({ cookies }))).status, 200);
  // Not from the app's own page: refused, session intact.
  assert.equal((await p.platform.handle(request({ method: "POST", path: "/_platform/v1/auth/logout", cookies }))).status, 403);
  const r = await p.platform.handle(request({ method: "POST", path: "/_platform/v1/auth/logout", cookies, headers: SAME_SITE }));
  assert.equal(r.status, 204);
  const c = r.cookies[0].toLowerCase();
  assert.ok(c.startsWith("__host-akmon_session=;"));
  assert.ok(c.includes("max-age=0") && c.includes("secure") && c.includes("httponly") && c.includes("path=/"));
  assert.equal(await p.db.get(sessionPk(cookies["__Host-akmon_session"]), "session"), null);
  assert.equal((await p.platform.handle(request({ cookies }))).status, 401);
});
