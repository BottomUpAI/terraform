// Login: the per-app confidential client's documents, the signing key, the
// DID allowlist, the pre-login cookie, the one-time public block read, the
// closest-first order, the session cookie, the reason codes, /me and logout. OAuth, handle resolution and Bluesky are fakes; nothing here touches
// the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { OAuthCallbackError, OAuthResolverError, OAuthResponseError } from "@atproto/oauth-client-node";
import { playerPk, sessionPk } from "../src/app.mjs";
import { CALLBACK_DEADLINE_MS, LOGIN_COOKIE, NOT_INVITED_MESSAGE, SCOPE, atprotoOAuth, authorizeReason, boundFetch, callbackReason, clientMetadata } from "../src/auth.mjs";
import { memoryDb } from "../src/db.mjs";
import { sessionStore, stateStore } from "../src/oauth-stores.mjs";
import { MOOTS_SK, ME_SK, mootRef } from "../src/bsky.mjs";
import { getOrCreateKey } from "../src/keys.mjs";
import { APP, DID_A, DID_B, DOMAIN, ENV, PDS, SAME_SITE, didDoc, fakeRepos, fakeSsm, fixedClock, request, signIn, testConfig, testPlatform } from "./fakes.mjs";

const ORIGIN = `https://${APP}.${DOMAIN}`;
const REF_SECRET = "test-ref-secret-0123456789";
const DID_C = "did:plc:cccccccccccccccccccccccc"; // never invited
const LOGIN = "/_platform/v1/auth/login";
const CALLBACK = "/_platform/v1/auth/callback";
const body = (res) => JSON.parse(res.body);
const quietly = (t) => t.mock.method(console, "log", () => {});
// Every log line, parsed, while the test runs.
function logLines(t) {
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(JSON.parse(line)));
  return lines;
}
const BLOCK = "at://did:plc:listownerxxxxxxxxxxxxxxxx/app.bsky.graph.block/x";
const LIST = "at://did:plc:listownerxxxxxxxxxxxxxxxx/app.bsky.graph.list/1";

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

// A follows or followers item: a profile view, as the public AppView gives it.
const view = (did) => ({ did, handle: `${did.slice(8)}.test`, displayName: `Moot ${did.slice(-4)}` });

// The public AppView: the player's follows and followers (DIDs), profiles, and
// getRelationships. `rels` maps a candidate's DID to its relationship's
// fields ({ blocking: BLOCK }), or to "notFound"; anyone else has none.
// Records every call.
function fakeAppView({ follows = [], followers = [], profiles = [], rels = {} } = {}) {
  const page = (all, params, key) => {
    const start = Number(params.cursor ?? 0);
    const slice = all.slice(start, start + Number(params.limit)).map(view);
    const next = start + Number(params.limit) < all.length ? String(start + Number(params.limit)) : undefined;
    return { [key]: slice, ...(next ? { cursor: next } : {}) };
  };
  const v = {
    calls: [],
    async get(nsid, params) {
      v.calls.push({ nsid, params });
      if (nsid === "app.bsky.graph.getFollows") return page(follows, params, "follows");
      if (nsid === "app.bsky.graph.getFollowers") return page(followers, params, "followers");
      if (nsid === "app.bsky.actor.getProfiles") return { profiles: profiles.filter((p) => params.actors.includes(p.did)) };
      if (nsid === "app.bsky.graph.getRelationships") {
        return {
          actor: params.actor,
          relationships: params.others.map((d) =>
            rels[d] === "notFound"
              ? { $type: "app.bsky.graph.defs#notFoundActor", actor: d, notFound: true }
              : { $type: "app.bsky.graph.defs#relationship", did: d, ...(rels[d] ?? {}) },
          ),
        };
      }
      throw new Error(`unexpected ${nsid}`);
    },
  };
  return v;
}

// The OAuth client factory, standing in for NodeOAuthClient: authorize writes
// state through the state store, callback reads and deletes it and writes the
// oauth session through the session store, and signOut deletes it. `did` is
// who signs in at Bluesky. The session has no reads; `get` is a trap that
// records any authenticated read the platform tries.
function fakeOAuth({ did = DID_A } = {}) {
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
                throw new Error(`no authenticated read: ${nsid}`);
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
function authPlatform({ config, manifest, oauth = fakeOAuth(), handles = fakeHandles(), appView = fakeAppView(), repos = null } = {}) {
  const p = testPlatform({ config, manifest, oauth, handles, bsky: appView, repos });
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

// The pre-login cookie a response sets: { value, attrs } or null.
function loginCookie(res) {
  const c = (res.cookies ?? []).find((x) => x.startsWith(`${LOGIN_COOKIE}=`));
  if (!c) return null;
  const [pair, ...attrs] = c.split(";").map((x) => x.trim());
  return { value: pair.slice(LOGIN_COOKIE.length + 1), attrs: attrs.map((a) => a.toLowerCase()) };
}

// True when the response clears the pre-login cookie.
const clearsLogin = (res) => {
  const c = loginCookie(res);
  return Boolean(c && c.value === "" && c.attrs.includes("max-age=0") && c.attrs.includes("path=/") && c.attrs.includes("secure"));
};

// Login, then the callback with the state the fake put in the authorize URL,
// from the same browser (it brings the pre-login cookie back), unless `cookies` says otherwise.
async function loginAndCallback(p, handle = "player-a.test", { cookies } = {}) {
  const r = await login(p.platform, handle);
  assert.equal(r.status, 302, "login redirects");
  const state = `state-${p.oauth.authorized.length}`;
  const jar = cookies ?? { [LOGIN_COOKIE]: loginCookie(r).value };
  return p.platform.handle(request({ path: CALLBACK, query: { state, code: "c", iss: "https://pds.test" }, cookies: jar }));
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
  // Identity only: no data permission at all.
  assert.equal(SCOPE, "atproto");
  assert.equal(m.scope, "atproto");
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
  // CloudFront forwards no Accept, so a navigation gets the page; JSON is for a caller that asks for it.
  assert.equal(r.status, 403);
  assert.match(r.headers["content-type"], /^text\/html/);
  assert.match(r.body, /isn't open to your account yet/);
  const asJson = await p.platform.handle(request({ path: LOGIN, query: { handle: "stranger.test" }, headers: { accept: "application/json" } }));
  assert.deepEqual(body(asJson), { error: "not invited", message: NOT_INVITED_MESSAGE });
  // Only the IP counter was touched; it already existed.
  assert.ok([...writes].every((k) => k.startsWith("rate#ip#")), [...writes].join(","));
  assert.equal(writes.size, 1);
  assert.equal(p.oauth.authorized.length, 0, "no authorization started");
  assert.equal(p.oauth.clients.length, 0);
  assert.equal(p.ssm.puts.length, 0, "no key made");
  assert.deepEqual(p.handles.calls, ["nobody.test", "stranger.test", "stranger.test"]);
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
  // Authorized by DID, with the handle and the pre-login nonce's hash carried as app state.
  const nonce = loginCookie(r).value;
  assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
  const browser = createHash("sha256").update(nonce).digest("base64url");
  assert.deepEqual(p.oauth.authorized, [{ input: DID_A, scope: SCOPE, state: JSON.stringify({ did: DID_A, handle: "player-a.test", browser }) }]);
  assert.ok(!p.oauth.authorized[0].state.includes(nonce), "the state holds only the hash");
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
  const cb = await p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(r).value } }));
  assert.equal(cb.status, 403);
  assert.equal(cb.status, 403);
  assert.match(cb.body, /isn't open to your account yet/);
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
  // The session, and the pre-login cookie cleared.
  assert.equal(cb.cookies.length, 2);
  assert.ok(clearsLogin(cb));
  const c = cb.cookies.find((x) => x.startsWith("__Host-akmon_session="));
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
  const rels = { [fakeDid(4)]: { blockedBy: BLOCK }, [fakeDid(2)]: { blocking: BLOCK } };
  const oauth = fakeOAuth();
  const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows, rels }) });
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 302);
  assert.equal(oauth.signOuts, 1);
  assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null, "no oauth session item left");
  assert.equal(await p.db.get("oauth#state#state-1", `app#${APP}`), null, "no state left");
  // Blocks were used once: the moot list leaves out the blocked and the blocking.
  const moots = (await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots;
  assert.deepEqual(moots.map((m) => m.did), [fakeDid(1), fakeDid(3)]);
  assert.ok(!JSON.stringify(await p.db.get(playerPk(APP, DID_A), "account")).includes(fakeDid(2)));
  // The token was used for nothing: no authenticated read at all.
  assert.equal(oauth.authCalls.length, 0);
});

test("the moot list's names come from the follows answer, with no profile read for them", async (t) => {
  quietly(t);
  const follows = [1, 2].map(fakeDid);
  const appView = fakeAppView({ follows, followers: follows });
  const p = authPlatform({ appView });
  assert.equal((await loginAndCallback(p)).status, 302);
  const moots = (await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots;
  assert.deepEqual(moots.map((m) => m.handle), follows.map((d) => view(d).handle));
  assert.deepEqual(moots.map((m) => m.display_name), follows.map((d) => view(d).displayName));
  // The only getProfiles is the player's own.
  assert.deepEqual(appView.calls.filter((c) => c.nsid === "app.bsky.actor.getProfiles").map((c) => c.params.actors), [[DID_A]]);
});

test("callback asks getRelationships about every candidate, 30 a call", async (t) => {
  quietly(t);
  const follows = Array.from({ length: 65 }, (_, i) => fakeDid(i + 1));
  // Blocked: the first and the last candidate, past any one call.
  const rels = { [fakeDid(1)]: { blocking: BLOCK }, [fakeDid(65)]: { blockedByList: LIST } };
  const appView = fakeAppView({ follows, followers: follows, rels });
  const oauth = fakeOAuth();
  const p = authPlatform({ oauth, appView: appView });
  assert.equal((await loginAndCallback(p)).status, 302);
  const calls = appView.calls.filter((c) => c.nsid === "app.bsky.graph.getRelationships");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.params.others.length), [30, 30, 5]);
  assert.ok(calls.every((c) => c.params.actor === DID_A));
  assert.deepEqual(calls.flatMap((c) => c.params.others), follows, "every candidate asked, once");
  assert.equal(oauth.authCalls.length, 0);
  const moots = (await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots;
  assert.equal(moots.length, 50);
  assert.ok(!moots.some((m) => m.did === fakeDid(1)), "a moot the player blocks is left out");
  // No candidates, no call.
  const none = fakeAppView();
  assert.equal((await loginAndCallback(authPlatform({ appView: none }))).status, 302);
  assert.ok(!none.calls.some((c) => c.nsid === "app.bsky.graph.getRelationships"));
});

test("a failed Bluesky read at callback is 503 with no session", async (t) => {
  for (const [name, breakIt, reason] of [
    ["AppView down", (p) => (p.deps.bsky.get = async () => { throw new Error("appview down"); }), "appview_failed"],
    ["ref secret", (p) => delete p.ssm.params[ENV.REF_SECRET_PARAM], "store_failed"],
    [
      "getRelationships down",
      (p) => {
        const real = p.deps.bsky.get;
        p.deps.bsky.get = async (n, params) => {
          if (n === "app.bsky.graph.getRelationships") throw new Error("appview 500");
          return real(n, params);
        };
      },
      "relationships_failed",
    ],
  ]) {
    const lines = logLines(t);
    const follows = [fakeDid(1)];
    const oauth = fakeOAuth();
    const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
    breakIt(p);
    const cb = await loginAndCallback(p);
    assert.equal(cb.status, 503, name);
    assert.equal(sessionCookie(cb), null, name);
    assert.equal(await p.db.get(playerPk(APP, DID_A), "account"), null, name);
    assert.equal(oauth.signOuts, 1, name);
    assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null, name);
    assert.equal(lines.find((l) => l.call === "GET /_platform/v1/auth/callback")?.reason, reason, name);
    t.mock.restoreAll();
  }
});

test("blocks either way, directly or by a list, and not-found candidates are left out and dropped", async (t) => {
  quietly(t);
  const follows = [1, 2, 3, 4, 5, 6, 7].map(fakeDid);
  const rels = {
    [fakeDid(2)]: { blocking: BLOCK },
    [fakeDid(3)]: { blockedBy: BLOCK },
    [fakeDid(4)]: { blockingByList: LIST },
    [fakeDid(5)]: { blockedByList: LIST },
    [fakeDid(6)]: "notFound",
    // Following and followed-by say nothing about blocks.
    [fakeDid(7)]: { following: "at://x/app.bsky.graph.follow/1", followedBy: "at://y/app.bsky.graph.follow/2" },
  };
  const p = authPlatform({ appView: fakeAppView({ follows, followers: follows, rels }) });
  const pk = playerPk(APP, DID_A);
  const sha16 = (d) => createHash("sha256").update(d).digest("hex").slice(0, 16);
  for (const n of [1, 2, 3, 4, 5, 6, 7]) await p.db.put({ pk, sk: `motif#${sha16(fakeDid(n))}`, motifs: "x" });
  assert.equal((await loginAndCallback(p)).status, 302);
  const moots = (await p.db.get(pk, MOOTS_SK)).moots;
  assert.deepEqual(moots.map((m) => m.did), [fakeDid(1), fakeDid(7)]);
  const left = [];
  for (const n of [1, 2, 3, 4, 5, 6, 7]) if (await p.db.get(pk, `motif#${sha16(fakeDid(n))}`)) left.push(n);
  assert.deepEqual(left, [1, 7]);
  // Never stored.
  assert.ok(!JSON.stringify(await p.db.query(pk)).includes("app.bsky.graph.block"));
});

test("a malformed getRelationships answer is 503: nothing dropped, no session", async (t) => {
  const follows = [1, 2].map(fakeDid);
  const ok = (others) => others.map((d) => ({ $type: "app.bsky.graph.defs#relationship", did: d }));
  const cases = {
    "not an object": () => "nope",
    "null": () => null,
    "relationships not an array": () => ({ actor: DID_A, relationships: {} }),
    "relationships missing": () => ({ actor: DID_A }),
    "another actor": (others) => ({ actor: DID_B, relationships: ok(others) }),
    "actor missing": (others) => ({ relationships: ok(others) }),
    "an item that is neither shape": (others) => ({ actor: DID_A, relationships: [...ok(others).slice(1), { handle: "x.test" }] }),
    "a null item": (others) => ({ actor: DID_A, relationships: [...ok(others), null] }),
    "an odd $type": (others) => ({ actor: DID_A, relationships: ok(others).map((r) => ({ ...r, $type: "app.bsky.actor.defs#profileView" })) }),
    "blocking not a string": (others) => ({ actor: DID_A, relationships: ok(others).map((r) => ({ ...r, blocking: true })) }),
    "blockedBy not a string": (others) => ({ actor: DID_A, relationships: ok(others).map((r) => ({ ...r, blockedBy: null })) }),
    "blockingByList not a string": (others) => ({ actor: DID_A, relationships: ok(others).map((r) => ({ ...r, blockingByList: { uri: LIST } })) }),
    "blockedByList not a string": (others) => ({ actor: DID_A, relationships: ok(others).map((r) => ({ ...r, blockedByList: 1 })) }),
    "a DID not asked": (others) => ({ actor: DID_A, relationships: [...ok(others), { did: fakeDid(9) }] }),
    "an asked DID missing": (others) => ({ actor: DID_A, relationships: ok(others).slice(1) }),
    "a notFound DID not asked": (others) => ({ actor: DID_A, relationships: [...ok(others), { actor: fakeDid(9), notFound: true }] }),
    "the player not found": (others) => ({ actor: DID_A, relationships: [...ok(others), { $type: "app.bsky.graph.defs#notFoundActor", actor: DID_A, notFound: true }] }),
    "the player not found instead": () => ({ actor: DID_A, relationships: [{ actor: DID_A, notFound: true }] }),
  };
  for (const [name, answer] of Object.entries(cases)) {
    const lines = logLines(t);
    const appView = fakeAppView({ follows, followers: follows });
    const real = appView.get;
    appView.get = async (n, params) => (n === "app.bsky.graph.getRelationships" ? answer(params.others) : real(n, params));
    const oauth = fakeOAuth();
    const p = authPlatform({ oauth, appView });
    // Something from an earlier login, which must not be dropped.
    await p.db.put({ pk: playerPk(APP, DID_A), sk: "motif#0000000000000000", motifs: "x" });
    const writes = recordWrites(p.db);
    const cb = await loginAndCallback(p);
    assert.equal(cb.status, 503, name);
    assert.equal(sessionCookie(cb), null, name);
    assert.ok(clearsLogin(cb), name);
    assert.ok(![...writes].some((k) => k.startsWith("session#") || k.includes("|session#") || k.endsWith("|account") || k.endsWith(`|${MOOTS_SK}`)), `${name}: ${[...writes].join(",")}`);
    assert.equal(await p.db.get(playerPk(APP, DID_A), MOOTS_SK), null, name);
    assert.ok(await p.db.get(playerPk(APP, DID_A), "motif#0000000000000000"), `${name}: nothing dropped`);
    assert.equal(oauth.signOuts, 1, name);
    assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null, name);
    assert.equal(lines.find((l) => l.call === "GET /_platform/v1/auth/callback")?.reason, "appview_malformed", name);
    t.mock.restoreAll();
  }
});

test("a malformed AppView list at callback is 503: nothing dropped, no session", async (t) => {
  const follows = [1, 2].map(fakeDid);
  for (const nsid of ["app.bsky.graph.getFollows", "app.bsky.graph.getFollowers"]) {
    const lines = logLines(t);
    const appView = fakeAppView({ follows, followers: follows });
    const real = appView.get;
    // A 200 whose body has no list.
    appView.get = async (n, params) => (n === nsid ? { cursor: "" } : real(n, params));
    const p = authPlatform({ appView });
    await p.db.put({ pk: playerPk(APP, DID_A), sk: "motif#0000000000000000", motifs: "x" });
    const cb = await loginAndCallback(p);
    assert.equal(cb.status, 503, nsid);
    assert.equal(sessionCookie(cb), null, nsid);
    assert.ok(await p.db.get(playerPk(APP, DID_A), "motif#0000000000000000"), `${nsid}: dropStale never ran`);
    assert.equal(await p.db.get(playerPk(APP, DID_A), MOOTS_SK), null);
    assert.equal(lines.find((l) => l.call === "GET /_platform/v1/auth/callback")?.reason, "appview_malformed");
    t.mock.restoreAll();
  }
});

test("a login whose lists are cut keeps absent moots' creatures", async (t) => {
  quietly(t);
  // 2,001 follows and followers: page 20 still has a cursor, so the lists are cut.
  const many = Array.from({ length: 2001 }, (_, i) => fakeDid(i + 1));
  // 1 is blocked (in the window); 2001 is past the window.
  const appView = fakeAppView({ follows: many, followers: many, rels: { [fakeDid(1)]: { blocking: BLOCK } } });
  const p = authPlatform({ appView });
  const pk = playerPk(APP, DID_A);
  const sha16 = (d) => createHash("sha256").update(d).digest("hex").slice(0, 16);
  await p.db.put({ pk, sk: `motif#${sha16(fakeDid(1))}`, motifs: "blocked one" });
  await p.db.put({ pk, sk: `motif#${sha16(fakeDid(2001))}`, motifs: "past the window" });
  await p.db.put({ pk, sk: `motif#${sha16(fakeDid(2))}`, motifs: "still here" });
  assert.equal((await loginAndCallback(p)).status, 302);
  assert.equal(await p.db.get(pk, `motif#${sha16(fakeDid(1))}`), null, "blocked: dropped");
  assert.ok(await p.db.get(pk, `motif#${sha16(fakeDid(2001))}`), "absent from a cut list: kept");
  assert.ok(await p.db.get(pk, `motif#${sha16(fakeDid(2))}`), "a mutual: kept");
  // Every one of the 2,000 candidates was asked about, 30 a call.
  const calls = appView.calls.filter((c) => c.nsid === "app.bsky.graph.getRelationships");
  assert.equal(calls.length, 67);
  assert.equal(new Set(calls.flatMap((c) => c.params.others)).size, 2000);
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
  const cases = {
    // The block read that hangs, cut off by the signal it was given.
    "getRelationships": (p, w) => {
      const real = p.deps.bsky.get;
      p.deps.bsky.get = (nsid, q, opts) => (nsid === "app.bsky.graph.getRelationships" ? w.wait(opts?.signal) : real(nsid, q, opts));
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
    const oauth = fakeOAuth();
    const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
    const started = await login(p.platform);
    assert.equal(started.status, 302);
    const w = waiter();
    breakIt(p, w);
    const writes = recordWrites(p.db);
    const pending = p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(started).value } }));
    await w.reached;
    t.mock.timers.tick(CALLBACK_DEADLINE_MS - 1);
    assert.ok(!w.signals[0].aborted, `${name}: not before the deadline`);
    t.mock.timers.tick(1001);
    const cb = await pending;
    assert.equal(cb.status, 503, name);
    assert.equal(sessionCookie(cb), null, name);
    assert.ok(clearsLogin(cb), name);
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
  assert.ok(clearsLogin(replay));
});

// --- The pre-login cookie (login CSRF) ------------------------------------------------

test("login sets a short-lived __Host- pre-login cookie with a fresh nonce", async (t) => {
  quietly(t);
  const p = authPlatform();
  const a = loginCookie(await login(p.platform));
  const b = loginCookie(await login(p.platform));
  assert.ok(a && b);
  assert.notEqual(a.value, b.value, "a fresh nonce per login");
  for (const attr of ["httponly", "secure", "samesite=lax", "path=/", "max-age=600"]) assert.ok(a.attrs.includes(attr), attr);
  assert.ok(!a.attrs.some((x) => x.startsWith("domain")));
  // Nothing on a refusal.
  assert.equal(loginCookie(await login(p.platform, "stranger.test")), null);
  assert.equal(loginCookie(await login(p.platform, "nobody.test")), null);
});

// A callback that must be refused for its browser: 400, nothing written, token signed out, cookie cleared.
async function refusedForBrowser(t, cookies) {
  const lines = logLines(t);
  const follows = [fakeDid(1)];
  const oauth = fakeOAuth();
  const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }) });
  let profileReads = 0;
  const real = p.deps.bsky.get;
  p.deps.bsky.get = async (n, params) => {
    profileReads++;
    return real(n, params);
  };
  const r = await login(p.platform);
  const writes = recordWrites(p.db);
  const jar = typeof cookies === "function" ? cookies(loginCookie(r).value) : cookies;
  const cb = await p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: jar }));
  assert.equal(cb.status, 400);
  assert.deepEqual(body(cb), { error: "login failed" });
  assert.equal(sessionCookie(cb), null);
  assert.ok(clearsLogin(cb));
  // Only the OAuth library's own items moved (the state taken, the oauth session set and deleted).
  assert.ok([...writes].every((k) => k.startsWith("oauth#")), [...writes].join(","));
  assert.equal(await p.db.get(playerPk(APP, DID_A), "account"), null);
  assert.equal(await p.db.get(playerPk(APP, DID_A), MOOTS_SK), null);
  assert.deepEqual(await p.db.query(playerPk(APP, DID_A)), [], "no session pointer");
  assert.equal(oauth.authCalls.length, 0, "no authenticated read");
  assert.equal(profileReads, 0, "no AppView read");
  assert.equal(oauth.signOuts, 1, "the token is still signed out");
  assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null);
  assert.equal(lines.find((l) => l.call === "GET /_platform/v1/auth/callback")?.reason, "state_mismatch");
}

test("a callback without the pre-login cookie is 400 and writes nothing", async (t) => {
  await refusedForBrowser(t, {});
});

test("a callback with another login's nonce is 400 and writes nothing", async (t) => {
  // An attacker's own login, finished in the victim's browser: the victim holds a different nonce.
  await refusedForBrowser(t, (mine) => ({ [LOGIN_COOKIE]: mine.slice(0, -2) + (mine.endsWith("AA") ? "BB" : "AA") }));
  await refusedForBrowser(t, { [LOGIN_COOKIE]: "" });
  await refusedForBrowser(t, { [LOGIN_COOKIE]: "x".repeat(4096) });
});

test("a callback from the browser that started it succeeds and clears the cookie", async (t) => {
  quietly(t);
  const p = authPlatform();
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 302);
  assert.ok(sessionCookie(cb));
  assert.ok(clearsLogin(cb));
  // An older login's nonce no longer matches a newer login in the same browser.
  const first = await login(p.platform);
  await login(p.platform);
  const stale = await p.platform.handle(request({ path: CALLBACK, query: { state: `state-${p.oauth.authorized.length}`, code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(first).value } }));
  assert.equal(stale.status, 400);
});

test("every callback answer clears the pre-login cookie", async (t) => {
  quietly(t);
  // 400: unknown state.
  const p = authPlatform();
  assert.ok(clearsLogin(await p.platform.handle(request({ path: CALLBACK, query: { state: "made-up", code: "c" } }))));
  // 403: not invited.
  const q = authPlatform({ oauth: fakeOAuth({ did: DID_C }) });
  const notInvited = await loginAndCallback(q);
  assert.equal(notInvited.status, 403);
  assert.ok(clearsLogin(notInvited));
  // 503: the AppView is down.
  const r = authPlatform();
  const started = await login(r.platform);
  r.deps.bsky.get = async () => {
    throw new Error("appview down");
  };
  const down = await r.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(started).value } }));
  assert.equal(down.status, 503);
  assert.ok(clearsLogin(down));
  // 500: something the callback didn't expect.
  const s = authPlatform();
  const ok = await login(s.platform);
  const client = s.oauth.client.bind(s.oauth);
  s.oauth.client = (o) => {
    const c = client(o);
    const cb = c.callback;
    c.callback = async (params) => {
      const r = await cb(params);
      return Object.defineProperty({ ...r }, "state", {
        get() {
          throw new Error("unexpected");
        },
      });
    };
    return c;
  };
  const err = await s.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(ok).value } }));
  assert.equal(err.status, 500);
  assert.ok(clearsLogin(err));
});

// --- Closest first -------------------------------------------------------------------

const DAY = 86400;
// A like of one of `did`'s posts, `days` before the fixed clock's now.
const likeOf = (did, days = 1) => ({ $type: "app.bsky.feed.like", subject: { uri: `at://${did}/app.bsky.feed.post/3k`, cid: "bafy" }, createdAt: new Date((fixedClock().now() - days * DAY) * 1000).toISOString() });
const likes = (did, n) => Array.from({ length: n }, () => likeOf(did));
// The closeness reads' fallback lines.
const fallbacks = (lines) => lines.filter((l) => l.reason === "closeness_unavailable");

test("the moot list comes closest first, picked after blocks and hides", async (t) => {
  const lines = logLines(t);
  const follows = Array.from({ length: 60 }, (_, i) => fakeDid(i + 1));
  // The closest are past the first 50 in follows order: 58 most, then 57, 56, 55.
  // 59 is blocked and 60 hidden; both are close, and both stay out.
  const records = {
    "app.bsky.feed.like": [...likes(fakeDid(55), 1), ...likes(fakeDid(56), 2), ...likes(fakeDid(57), 3), ...likes(fakeDid(59), 9), ...likes(fakeDid(60), 9)],
    // Two posts that mention 58: 3 each.
    "app.bsky.feed.post": [1, 2].map(() => ({ $type: "app.bsky.feed.post", text: "hi", createdAt: likeOf(DID_A).createdAt, facets: [{ features: [{ $type: "app.bsky.richtext.facet#mention", did: fakeDid(58) }] }] })),
  };
  const repos = fakeRepos({ records });
  const appView = fakeAppView({ follows, followers: follows, rels: { [fakeDid(59)]: { blocking: BLOCK } } });
  const p = authPlatform({ appView, repos });
  const pk = playerPk(APP, DID_A);
  await p.db.put({ pk, sk: `hidden#${mootRef(REF_SECRET, APP, fakeDid(60))}`, hidden_at: 1 });
  const sha16 = (d) => createHash("sha256").update(d).digest("hex").slice(0, 16);
  // Mutuals the 50 leave out keep what they have.
  for (const n of [1, 50, 54]) await p.db.put({ pk, sk: `motif#${sha16(fakeDid(n))}`, motifs: "x" });
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 302);
  const item = await p.db.get(pk, MOOTS_SK);
  const want = [58, 57, 56, 55, ...Array.from({ length: 46 }, (_, i) => i + 1)].map(fakeDid);
  assert.deepEqual(item.moots.map((m) => m.did), want);
  for (const n of [1, 50, 54]) assert.ok(await p.db.get(pk, `motif#${sha16(fakeDid(n))}`), `${n} keeps its motif`);
  // The page sees the same order, and nothing of the scores.
  const got = await p.platform.handle(request({ path: "/_platform/v1/bsky/moots", cookies: { "__Host-akmon_session": sessionCookie(cb) } }));
  assert.equal(got.status, 200);
  assert.deepEqual(body(got).map((m) => m.handle), want.map((d) => view(d).handle));
  assert.ok(body(got).every((m) => Object.keys(m).join() === "ref,handle,display_name"));
  assert.ok(item.moots.every((m) => Object.keys(m).join() === "ref,did,handle,display_name,avatar"));
  assert.deepEqual(Object.keys(item).sort(), ["expires_at", "moots", "pk", "sk"]);
  // Nothing in the partition or the logs says how close anyone is.
  const stored = JSON.stringify(await p.db.query(pk));
  for (const word of ["score", "closeness", "app.bsky.feed"]) assert.ok(!stored.includes(word), word);
  assert.deepEqual(fallbacks(lines), []);
  // The reads were the player's own records, unauthenticated, under the login's deadline.
  assert.equal(repos.calls[0].href, `https://plc.directory/${DID_A}`);
  assert.ok(repos.calls.slice(1).every((u) => u.origin === PDS && u.searchParams.get("repo") === DID_A));
  assert.ok(repos.signals.every((s) => s instanceof AbortSignal));
  assert.equal(p.oauth.authCalls.length, 0);
});

test("closeness that can't be read never fails the login: one line, no names, the follows order or what was read", async (t) => {
  const follows = [1, 2, 3, 4].map(fakeDid);
  const listing = (u) => u.pathname === "/xrpc/com.atproto.repo.listRecords";
  // Likes for 4 on pages 1 and 2, for 2 on page 3.
  const paged = { "app.bsky.feed.like": [...likes(fakeDid(4), 200), ...likes(fakeDid(2), 300)] };
  const cases = [
    ["PLC failing", { answer: async (u) => { if (!listing(u)) throw new Error(`plc 500 for ${DID_A}`); } }, follows],
    ["a document without a PDS", { doc: { id: DID_A, service: [] } }, follows],
    ["an http: PDS", { doc: didDoc(DID_A, "http://pds.example.com") }, follows],
    ["a document for another DID", { doc: didDoc(DID_B) }, follows],
    ["listRecords failing on page 1", { records: paged, answer: async (u) => { if (listing(u)) throw new Error(`pds.example.com 502 ${DID_A}`); } }, follows],
    ["a malformed page 3", { records: paged, answer: async (u) => (listing(u) && u.searchParams.get("cursor") === "200" ? { records: "x" } : undefined) }, [4, 1, 2, 3].map(fakeDid)],
  ];
  for (const [name, opts, want] of cases) {
    const lines = logLines(t);
    const repos = fakeRepos(opts);
    const p = authPlatform({ appView: fakeAppView({ follows, followers: follows }), repos });
    const cb = await loginAndCallback(p);
    assert.equal(cb.status, 302, name);
    assert.ok(sessionCookie(cb), name);
    assert.deepEqual((await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots.map((m) => m.did), want, name);
    const fb = fallbacks(lines);
    assert.equal(fb.length, 1, name);
    assert.deepEqual(Object.keys(fb[0]).sort(), ["app", "at", "call", "outcome", "reason"], name);
    assert.deepEqual({ call: fb[0].call, outcome: fb[0].outcome }, { call: "closeness", outcome: "fallback" }, name);
    const all = lines.map((l) => JSON.stringify(l)).join("\n");
    for (const secret of [DID_A, ...follows, "player-a.test", "pds.example.com", "plc.directory", "500", "502"]) assert.ok(!all.includes(secret), `${name}: ${secret}`);
    t.mock.restoreAll();
  }
});

test("closeness stops at its own 15 s budget, and the login goes on", async (t) => {
  const lines = logLines(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const follows = [1, 2, 3].map(fakeDid);
  let reached;
  const hanging = new Promise((r) => (reached = r));
  const repos = fakeRepos({
    answer: (u, signal) => {
      if (u.pathname !== "/xrpc/com.atproto.repo.listRecords") return undefined;
      reached();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const p = authPlatform({ appView: fakeAppView({ follows, followers: follows }), repos });
  const started = await login(p.platform);
  const pending = p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(started).value } }));
  await hanging;
  t.mock.timers.tick(14_999);
  assert.ok(repos.signals.slice(1).every((s) => !s.aborted), "not before 15 s");
  t.mock.timers.tick(1);
  const cb = await pending;
  assert.equal(cb.status, 302);
  assert.deepEqual((await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots.map((m) => m.did), follows);
  assert.equal(fallbacks(lines).length, 1);
  t.mock.timers.reset();
});

test("closeness's budget is cut to leave 10 s of the deadline, or skipped, and the login goes on", async (t) => {
  for (const [slowMs, budgetMs] of [[36_000, 4_000], [41_000, 0]]) {
    const lines = logLines(t);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const follows = [1, 2, 3].map(fakeDid);
    // The follows read takes slowMs (the AppView is slow), so little of the 50 s is left.
    const appView = fakeAppView({ follows, followers: follows });
    const real = appView.get;
    let slowed;
    const slow = new Promise((r) => (slowed = r));
    appView.get = async (n, params) => {
      if (n === "app.bsky.graph.getFollows") {
        await new Promise((res) => {
          setTimeout(res, slowMs);
          slowed();
        });
      }
      return real(n, params);
    };
    let reached;
    const hanging = new Promise((r) => (reached = r));
    const repos = fakeRepos({
      answer: (u, signal) => {
        if (u.pathname !== "/xrpc/com.atproto.repo.listRecords") return undefined;
        reached();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    });
    const p = authPlatform({ appView, repos });
    const started = await login(p.platform);
    const pending = p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(started).value } }));
    await slow;
    t.mock.timers.tick(slowMs);
    if (budgetMs > 0) {
      await hanging;
      t.mock.timers.tick(budgetMs - 1);
      assert.ok(repos.signals.every((s) => !s.aborted), `${slowMs}: not before ${budgetMs} ms`);
      t.mock.timers.tick(1);
    }
    const cb = await pending;
    assert.equal(cb.status, 302, String(slowMs));
    assert.ok(sessionCookie(cb), String(slowMs));
    assert.deepEqual((await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots.map((m) => m.did), follows, String(slowMs));
    assert.equal(fallbacks(lines).length, 1, String(slowMs));
    if (budgetMs === 0) assert.equal(repos.calls.length, 0, "no time left: nothing read");
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("past the login's deadline during closeness, the login fails as before", async (t) => {
  const lines = logLines(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const follows = [1, 2].map(fakeDid);
  let reached;
  const hanging = new Promise((r) => (reached = r));
  const repos = fakeRepos({
    answer: (u, signal) => {
      if (u.pathname !== "/xrpc/com.atproto.repo.listRecords") return undefined;
      reached();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const oauth = fakeOAuth();
  const p = authPlatform({ oauth, appView: fakeAppView({ follows, followers: follows }), repos });
  // The OAuth callback takes 40 s, so the deadline comes before closeness's own 15 s.
  let slowed;
  const slow = new Promise((r) => (slowed = r));
  const client = p.oauth.client.bind(p.oauth);
  p.oauth.client = (o) => {
    const c = client(o);
    const cb = c.callback;
    c.callback = async (params) => {
      const r = await cb(params);
      await new Promise((res) => {
        setTimeout(res, 40_000);
        slowed();
      });
      return r;
    };
    return c;
  };
  const started = await login(p.platform);
  const pending = p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(started).value } }));
  await slow;
  t.mock.timers.tick(40_000);
  await hanging;
  t.mock.timers.tick(CALLBACK_DEADLINE_MS - 40_000);
  const cb = await pending;
  assert.equal(cb.status, 503);
  assert.equal(sessionCookie(cb), null);
  assert.equal(await p.db.get(playerPk(APP, DID_A), MOOTS_SK), null);
  assert.equal(lines.find((l) => l.call === "GET /_platform/v1/auth/callback")?.reason, "deadline");
  assert.deepEqual(fallbacks(lines), []);
  assert.equal(oauth.signOuts, 1);
  t.mock.timers.reset();
});

test("a failed block read stops closeness, and logs no fallback", async (t) => {
  const lines = logLines(t);
  const follows = [1, 2].map(fakeDid);
  const appView = fakeAppView({ follows, followers: follows });
  const real = appView.get;
  let release;
  const gate = new Promise((r) => (release = r));
  appView.get = async (n, params) => {
    if (n !== "app.bsky.graph.getRelationships") return real(n, params);
    await gate;
    throw new Error("appview 500");
  };
  const repos = fakeRepos({
    answer: (u, signal) => {
      if (u.pathname !== "/xrpc/com.atproto.repo.listRecords") return undefined;
      release();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const p = authPlatform({ appView, repos });
  const cb = await loginAndCallback(p);
  assert.equal(cb.status, 503);
  assert.equal(lines.find((l) => l.call === "GET /_platform/v1/auth/callback")?.reason, "relationships_failed");
  assert.ok(repos.signals.length > 1 && repos.signals.every((s) => s.aborted), "its reads were cut off");
  assert.deepEqual(fallbacks(lines), []);
});

// --- Reason codes --------------------------------------------------------------------

test("a refused scope logs its code, and no handle or DID", async (t) => {
  const lines = logLines(t);
  const p = authPlatform();
  const started = await login(p.platform, "player-a.test");
  // Bluesky sends the player back with error=invalid_scope; the library throws OAuthCallbackError.
  const client = p.oauth.client.bind(p.oauth);
  p.oauth.client = (o) => {
    const c = client(o);
    c.callback = async (params) => {
      throw new OAuthCallbackError(params, `scope refused for ${DID_A} (player-a.test) at https://pds.test`, JSON.stringify({ did: DID_A }));
    };
    return c;
  };
  const cb = await p.platform.handle(request({ path: CALLBACK, query: { state: "state-1", error: "invalid_scope", error_description: "player-a.test" }, cookies: { [LOGIN_COOKIE]: loginCookie(started).value } }));
  assert.equal(cb.status, 400);
  const line = lines.find((l) => l.call === "GET /_platform/v1/auth/callback");
  assert.equal(line.reason, "scope_refused");
  const all = lines.map((l) => JSON.stringify(l)).join("\n");
  for (const secret of [DID_A, "player-a.test", "pds.test", "scope refused"]) assert.ok(!all.includes(secret), secret);
  // At PAR, the authorization server's invalid_scope is the same code.
  const q = authPlatform();
  q.oauth.client = () => ({
    async authorize() {
      throw new OAuthResponseError(new Response(null, { status: 400 }), { error: "invalid_scope", error_description: `no rpc for ${DID_A}` });
    },
  });
  const r = await login(q.platform);
  assert.equal(r.status, 502);
  assert.equal(lines.at(-1).reason, "scope_refused");
  assert.ok(!JSON.stringify(lines.at(-1)).includes(DID_A));
});

test("reason codes come from the error's class, never its text", () => {
  const params = (q) => new URLSearchParams(q);
  // Callback.
  assert.equal(callbackReason(new OAuthCallbackError(params("state=s"), "Unknown authorization session \"s\"")), "state_unknown");
  assert.equal(callbackReason(new OAuthCallbackError(params("state=s&error=access_denied"), undefined, "{}")), "login_denied");
  assert.equal(callbackReason(new OAuthCallbackError(params("state=s&error=insufficient_scope"), undefined, "{}")), "scope_refused");
  assert.equal(callbackReason(new OAuthCallbackError(params("state=s&code=c"), "x", "{}", new OAuthResponseError(new Response(null, { status: 400 }), { error: "invalid_grant" }))), "token_failed");
  assert.equal(callbackReason(new OAuthCallbackError(params("state=s&code=c"), "x", "{}", new OAuthResolverError("no"))), "resolve_failed");
  assert.equal(callbackReason(new OAuthCallbackError(params("state=s&code=c"), "Issuer mismatch", "{}")), "callback_failed");
  assert.equal(callbackReason(new Error("invalid_scope")), "callback_failed", "text is never read");
  // Authorize.
  assert.equal(authorizeReason(new OAuthResolverError("Unable to resolve identity")), "resolve_failed");
  assert.equal(authorizeReason(new OAuthResponseError(new Response(null, { status: 400 }), { error: "invalid_request" })), "par_failed");
  assert.equal(authorizeReason(new TypeError("fetch failed")), "par_failed");
});

test("a failed handle lookup and a failed key read log their codes", async (t) => {
  const lines = logLines(t);
  const p = authPlatform();
  p.handles.resolve = async () => {
    throw new Error(`dns down for player-a.test`);
  };
  assert.equal((await login(p.platform)).status, 400);
  assert.equal(lines.at(-1).reason, "resolve_failed");
  const q = authPlatform();
  q.ssm.params[`${ENV.KEYS_PREFIX}${APP}`] = new Error("ssm down");
  q.ssm.putParameter = async () => {
    throw new Error("ssm down");
  };
  assert.equal((await login(q.platform)).status, 503);
  assert.equal(lines.at(-1).reason, "key_failed");
  assert.ok(!lines.map((l) => JSON.stringify(l)).join("").includes("player-a.test"));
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

test("the real OAuth client takes the shipped metadata and scope, and refuses an unknown state before any fetch", async () => {
  const clock = fixedClock();
  const db = memoryDb({ clock });
  const key = await getOrCreateKey(fakeSsm(), "/apps/keys/real-client");
  let fetches = 0;
  const fetch = async () => {
    fetches++;
    throw new Error("no network in tests");
  };
  // The constructor validates the client metadata, the scope included.
  const client = atprotoOAuth({ fetch }).client({ metadata: clientMetadata(APP, DOMAIN, "Night Shift"), key, stateStore: stateStore(db, clock, APP), sessionStore: sessionStore(db, clock, APP) });
  const err = await client.callback(new URLSearchParams("state=made-up&code=c")).catch((e) => e);
  assert.ok(err instanceof OAuthCallbackError);
  assert.equal(callbackReason(err), "state_unknown");
  assert.equal(fetches, 0);
});

// --- An audience at login (audience.mjs) --------------------------------------------

const AUD_LIST = "at://did:plc:listownerxxxxxxxxxxxxxxx/app.bsky.graph.list/aud";
function audiencePlayers({ stored, denied, audience = { lists: [AUD_LIST] } } = {}) {
  const config = testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_A], caps: {}, audience } } });
  const p = authPlatform({ config, oauth: fakeOAuth({ did: DID_B }) });
  const put = (sk, dids) => p.db.put({ pk: `audience#${APP}`, sk, dids, count: dids.length });
  return { ...p, put, ready: async () => { if (stored) await put("members", stored); if (denied) await put("denied", denied); } };
}

test("a person in the stored audience can sign in end to end; everyone else is told kindly", async (t) => {
  quietly(t);
  const p = audiencePlayers({ stored: [DID_B] });
  await p.ready();
  const r = await loginAndCallback(p, "player-b.test");
  assert.equal(r.status, 302);
  assert.ok(sessionCookie(r));
  // DID_C is in no list.
  const no = await p.platform.handle(request({ path: LOGIN, query: { handle: "stranger.test" }, headers: { accept: "application/json" } }));
  assert.equal(no.status, 403);
  assert.deepEqual(body(no), { error: "not invited", message: NOT_INVITED_MESSAGE });
  assert.equal(p.oauth.authorized.length, 1, "nothing started for the stranger");
});

test("an app the config doesn't name takes the default entry's guests; the interview page never does", async (t) => {
  quietly(t);
  const apps = { default: { enabled: true, allowlist_dids: [DID_A], audience: { lists: [AUD_LIST] } } };
  const p = authPlatform({ config: testConfig({ apps }), oauth: fakeOAuth({ did: DID_B }) });
  await p.db.put({ pk: "audience#default", sk: "members", dids: [DID_B], count: 1 });
  const r = await loginAndCallback(p, "player-b.test");
  assert.equal(r.status, 302);
  assert.ok(sessionCookie(r));
  const no = await p.platform.handle(request({ path: LOGIN, query: { handle: "stranger.test" }, headers: { accept: "application/json" } }));
  assert.equal(no.status, 403);
  // An entry of its own is the whole answer: nothing is added from the default.
  const own = authPlatform({ config: testConfig({ apps: { ...apps, [APP]: { enabled: true, allowlist_dids: [DID_A] } } }), oauth: fakeOAuth({ did: DID_B }) });
  await own.db.put({ pk: "audience#default", sk: "members", dids: [DID_B], count: 1 });
  assert.equal((await own.platform.handle(request({ path: LOGIN, query: { handle: "player-b.test" }, headers: { accept: "application/json" } }))).status, 403);
});

test("the callback checks the audience again for the DID that really signed in", async (t) => {
  quietly(t);
  // The browser started as the invited DID_A, but Bluesky signed in DID_B, who is not in the audience.
  const p = audiencePlayers({ stored: [] });
  await p.ready();
  const r = await loginAndCallback(p, "player-a.test");
  assert.equal(r.status, 403);
  assert.equal(sessionCookie(r), null);
});

test("a browser that navigates to login as a stranger gets a kind page: no names, how to ask, nothing stored", async (t) => {
  quietly(t);
  const p = audiencePlayers({ stored: [] });
  await p.ready();
  const writes = recordWrites(p.db);
  // No Accept header at all, as CloudFront forwards it.
  const r = await p.platform.handle(request({ path: LOGIN, query: { handle: "stranger.test" } }));
  assert.equal(r.status, 403);
  assert.match(r.headers["content-type"], /^text\/html; charset=utf-8$/);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.match(r.body, /isn't open to your account yet/);
  assert.match(r.body, /ask whoever shared the link/);
  assert.match(r.body, /write to the maker on Bluesky and ask to be added/);
  assert.doesNotMatch(r.body, /did:|stranger|@|<style|style=|<script/);
  assert.ok([...writes].every((k) => k.startsWith("rate#ip#")), "nothing but the rate counter written");
  // The same words for someone on the block list: the page says nothing about why.
  const q = audiencePlayers({ stored: [DID_B], denied: [DID_B], audience: { lists: [AUD_LIST], block_lists: ["at://did:plc:listownerxxxxxxxxxxxxxxx/app.bsky.graph.list/blk"], owner_did: "did:plc:listownerxxxxxxxxxxxxxxx" } });
  await q.ready();
  const rb = await q.platform.handle(request({ path: LOGIN, query: { handle: "player-b.test" } }));
  assert.equal(rb.status, 403);
  assert.equal(rb.body, r.body);
  // A title with markup is escaped, never written as markup.
  const { notInvited } = await import("../src/auth.mjs");
  const hostile = notInvited({ headers: {}, manifest: { title: `<img src=x onerror=alert(1)>"&'` } });
  assert.doesNotMatch(hostile.body, /<img/);
  assert.match(hostile.body, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&amp;&#39;/);
});

// --- What reaches the log -------------------------------------------------------------

test("no DID or handle reaches a log line, on any login path, errors included; the counted outcomes are named", async (t) => {
  // Every place a line could go: console.*, and the process's own streams.
  const sinks = [];
  for (const m of ["log", "info", "warn", "error", "debug"]) t.mock.method(console, m, (...a) => sinks.push(a.map(String).join(" ")));
  t.mock.method(process.stdout, "write", (c) => (sinks.push(String(c)), true));
  t.mock.method(process.stderr, "write", (c) => (sinks.push(String(c)), true));
  const lines = () => sinks.filter((x) => x.startsWith("{")).map((x) => JSON.parse(x));
  const leak = `${DID_A} ${DID_B} ${DID_C} player-a.test player-b.test stranger.test pds.test`;

  // Allowed, then refused (at login, and at the callback for a DID that left the list).
  const ok = authPlatform();
  assert.equal((await loginAndCallback(ok)).status, 302);
  assert.equal((await login(ok.platform, "stranger.test")).status, 403);
  const gone = authPlatform();
  const r = await login(gone.platform);
  gone.ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_B] } } }));
  gone.clock.advance(61); // past the config cache
  const before = lines().filter((l) => l.outcome === "login_refused").length;
  const refusedAtCallback = await gone.platform.handle(request({ path: CALLBACK, query: { state: "state-1", code: "c" }, cookies: { [LOGIN_COOKIE]: loginCookie(r).value } }));
  assert.equal(refusedAtCallback.status, 403);
  assert.equal(lines().filter((l) => l.outcome === "login_refused").length, before + 1, "a callback refusal is counted too");
  // A signed-in call.
  await ok.platform.handle(request({ path: "/_platform/v1/me", cookies: { "__Host-akmon_session": sessionCookie(await loginAndCallback(ok)) } }));

  // Errors whose text carries a DID, a handle and a host: resolver, store, key, OAuth client, AppView.
  const boom = () => {
    throw new Error(`failed for ${leak}`);
  };
  const a = authPlatform();
  a.handles.resolve = boom;
  await login(a.platform);
  const b = authPlatform();
  b.ssm.putParameter = boom;
  b.ssm.getParameter = boom;
  await login(b.platform);
  const c = authPlatform();
  c.oauth.client = () => ({ authorize: boom, callback: boom });
  await login(c.platform);
  await c.platform.handle(request({ path: CALLBACK, query: { state: "s", code: "c" }, cookies: { [LOGIN_COOKIE]: "x" } }));
  const d = authPlatform();
  d.db.put = boom;
  d.db.get = boom;
  d.db.addWithCaps = boom;
  await login(d.platform);
  await d.platform.handle(request({ path: "/_platform/v1/me", cookies: { "__Host-akmon_session": "x" } }));
  const e = authPlatform({ appView: { get: boom } });
  await loginAndCallback(e);

  assert.ok(sinks.length >= 8, "lines were written");
  const all = sinks.join("\n");
  for (const secret of [DID_A, DID_B, DID_C, "did:plc", "player-a.test", "player-b.test", "stranger.test", "pds.test", "failed for"]) assert.ok(!all.includes(secret), secret);
  const outcomes = lines().map((l) => l.outcome);
  assert.ok(outcomes.includes("login_allowed"), "an allowed sign-in is named");
  assert.ok(outcomes.includes("login_refused"), "a refused sign-in is named");
  // Only a callback that set a session is "allowed"; only the 403 is "refused".
  for (const l of lines()) {
    if (l.outcome === "login_allowed") assert.equal(l.status, 302);
    if (l.outcome === "login_refused") assert.equal(l.status, 403);
  }
});

// --- the player's own profile, for the ref "me" ----------------------------------

const OWN_AVATAR = `https://cdn.bsky.app/img/avatar/plain/${DID_A}/bafkreiownavatar234567abcdefg@jpeg`;
const OWN = { did: DID_A, handle: "player-a.test", displayName: "Player A", avatar: OWN_AVATAR };

test("login keeps the player's own profile at bsky#me, and the moot list does not hold them", async (t) => {
  quietly(t);
  const follows = [1, 2].map(fakeDid);
  const p = authPlatform({ appView: fakeAppView({ follows, followers: follows, profiles: [OWN] }) });
  assert.equal((await loginAndCallback(p)).status, 302);
  const me = await p.db.get(playerPk(APP, DID_A), ME_SK);
  assert.deepEqual({ ...me, expires_at: undefined }, { pk: playerPk(APP, DID_A), sk: ME_SK, did: DID_A, handle: "player-a.test", display_name: "Player A", avatar: OWN_AVATAR, expires_at: undefined });
  assert.equal(me.expires_at, p.clock.now() + 24 * 3600);
  assert.ok(!(await p.db.get(playerPk(APP, DID_A), MOOTS_SK)).moots.some((m) => m.did === DID_A));
});

test("a profile that asks not to be shown, or has no avatar host we trust, is kept as a moot would be", async (t) => {
  quietly(t);
  for (const [name, profile, want] of [
    ["label", { ...OWN, labels: [{ val: "!no-unauthenticated" }] }, null],
    ["takedown", { ...OWN, labels: [{ val: "!takedown" }] }, null],
    ["handle.invalid", { ...OWN, handle: "handle.invalid" }, null],
    ["foreign avatar", { ...OWN, avatar: "https://example.com/a.jpg" }, { avatar: null }],
    ["no profile", null, null],
  ]) {
    const p = authPlatform({ appView: fakeAppView({ profiles: profile ? [profile] : [] }) });
    // An older copy from an earlier login must go when the profile can't be shown now.
    await p.db.put({ pk: playerPk(APP, DID_A), sk: ME_SK, did: DID_A, handle: "old.test", display_name: "", avatar: null });
    assert.equal((await loginAndCallback(p)).status, 302, name);
    const me = await p.db.get(playerPk(APP, DID_A), ME_SK);
    if (want === null) assert.equal(me, null, name);
    else assert.equal(me.avatar, want.avatar, name);
  }
});

test("an app that doesn't use bsky.moots keeps no own profile", async (t) => {
  quietly(t);
  const manifest = JSON.stringify({ platform: 1, title: "Plain", uses: ["auth", "store"], store_version: 1, store_since: 1 });
  const p = authPlatform({ manifest, appView: fakeAppView({ profiles: [OWN] }) });
  assert.equal((await loginAndCallback(p)).status, 302);
  assert.equal(await p.db.get(playerPk(APP, DID_A), ME_SK), null);
});
