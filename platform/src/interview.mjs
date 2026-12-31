// The interview page's public half (small-council plans/interview-public.md). The page itself runs on lefford and is never
// copied here: this module signs a visitor in (auth.mjs does the Bluesky part), then carries one request at a time to
// lefford and one answer back. Lefford asks for work (pull) and hands answers over (push); nothing here ever reaches it.
//
//   GET  /_platform/v1/interview/s/:token        the page (or the sign-in page, when not signed in)
//   POST /_platform/v1/interview/s/:token/go     a form post (works with no script); /save is the small script's
//   GET  /_platform/v1/interview/resume          where the sign-in lands: back to the link that was open
//   POST /_platform/v1/interview/lefford/pull    lefford: the waiting requests (signed)
//   POST /_platform/v1/interview/lefford/push    lefford: the answer to one (signed)
//
// Only the app named "interview" whose manifest uses auth and interview. Signed-in means the platform's own session, whose DID is
// still on the app's allowlist (one DID). The link names the session, the sign-in opens it: the link alone gets the sign-in page,
// the same page for a right link and a wrong one. Nothing is kept past a minute or so: a request waits in the table until pulled and
// an answer until fetched (the table's own sweep can take two days to remove what nobody fetched).
//
// Both directions are signed with HMACs of one shared key (SSM, never Terraform), each direction its own sub-key. Lefford to here:
// method, path, time, a nonce (used once) and the body's hash. Here to lefford: the id, the DID, the expiry, the method, the
// path and the body's hash. What comes back is relayed only after a check of status, headers and size; a redirect is never taken
// from lefford, it is always to the same link.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cachedRead } from "./config.mjs";
import { authRoutes } from "./auth.mjs";
import { failure } from "./http.mjs";
import { AVATAR_HOST, SUGGEST_CSS, SUGGEST_FORM, SUGGEST_JS } from "./signin-suggest.mjs";

export const APP = "interview";
export const BASE = "/_platform/v1/interview";
export const RET_COOKIE = "__Host-iv_ret";
export const MAX_BODY = 65536; // what the page takes (ivserver.MAX_BODY)
export const MAX_ANSWER = 200000; // a DynamoDB item is 400 KB
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[A-Za-z0-9_-]{16}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const SKEW = 60; // seconds a lefford request may differ from our clock
const LIFE = 40; // seconds a request waits to be pulled
const sha = (b) => createHash("sha256").update(b).digest("hex");
const mac = (key, parts) => createHmac("sha256", key).update(parts.join("\n")).digest("hex");
const same = (a, b) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Our own small stylesheet for the pages that do not come from lefford (sign-in): the page's colours and type, not its whole CSS.
const CSS = "*{box-sizing:border-box}body{margin:0;min-height:100vh;color:#efe3c6;font:18px/1.45 Georgia,serif;background:linear-gradient(#10213a,#0a1424 70%)}main{max-width:34rem;margin:0 auto;padding:18px 16px 48px}" +
  "h1{margin:6px auto 18px;width:max-content;max-width:100%;padding:6px 22px;font-size:15px;font-weight:400;letter-spacing:.32em;text-transform:uppercase;color:#e9c46a;border:3px double #b98d3c}" +
  "p{margin:0 0 14px}.state{font-size:24px;color:#e9c46a}.fine{margin-top:14px;color:#9c937c;font-size:14px}input{display:block;width:100%;min-height:54px;margin:8px 0 18px;padding:10px 12px;border:2px solid #b98d3c;border-radius:6px;background:#0a1424;color:inherit;font:inherit}" +
  "button{width:100%;min-height:56px;border:2px solid #b98d3c;border-radius:6px;background:#6f1d2b;color:#f6ecd0;font:inherit}" + SUGGEST_CSS;
const pin = (s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
const CSP = `default-src 'none'; style-src ${pin(CSS)}; base-uri 'none'; frame-ancestors 'none'`;
const SAFE_CSP = "default-src 'none'; frame-ancestors 'none'";
// same-origin, not no-referrer: under no-referrer browsers send `Origin: null` with a form post, which the exact Origin check refuses. The link still never leaves this origin.
const HEAD = { "content-type": "text/html; charset=utf-8", "referrer-policy": "same-origin", "x-frame-options": "DENY", "x-robots-tag": "noindex" };
const shell = (body) => `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>Bagatelle</title><style>${CSS}</style><main><h1>Bagatelle</h1>${body}</main>`;
const html = (status, body, extra = {}) => ({ status, headers: { ...HEAD, "content-security-policy": CSP }, body: shell(body), ...extra });
const SIGN_IN = `<p class=state>Sign in to open this page</p>${SUGGEST_FORM}<p class=fine>Bluesky is asked only who you are.</p><script>${SUGGEST_JS}</script>`;
// The sign-in page's own policy: its one script by hash, its own host to ask for suggestions, Bluesky's picture host for the faces.
const SIGN_IN_CSP = `${CSP}; script-src ${pin(SUGGEST_JS)}; connect-src 'self'; img-src ${AVATAR_HOST}`;
const signIn = (status, extra = {}) => ({ status, headers: { ...HEAD, "content-security-policy": SIGN_IN_CSP }, body: shell(SIGN_IN), ...extra });
const SIGN_OUT = `<form method=post action="signout"><p class=bar><button>Sign out</button></p></form>`;
const LATER = (what) => html(504, `<p class=state>${what}</p><p class=fine>Nothing was lost. Reload this page in a minute.</p>`);
const retCookie = (v, age) => `${RET_COOKIE}=${v}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;

// The shared key, from SSM (read through the platform's 60 s cache). Null when it is missing: the whole page is then closed.
async function keys(deps) {
  const param = deps.env.INTERVIEW_KEY_PARAM;
  if (!param) return null;
  const raw = await cachedRead(deps.ssm, `iv-key:${param}`, deps.clock, async () => {
    try {
      const v = await deps.ssm.getParameter(param);
      return typeof v === "string" && v.length >= 32 ? v : null;
    } catch {
      return null;
    }
  });
  return raw && { up: mac(raw, ["lefford-to-aws"]), down: mac(raw, ["aws-to-lefford"]) };
}

const ours = (req) => req.app === APP && ["auth", "interview"].every((u) => req.manifest?.uses?.includes(u));

// A page request, signed in or not. `sub` is "" (the page), "go" or "save".
async function visit(req, deps, sub) {
  if (!ours(req)) return failure(404, "not found");
  if (background(req.headers) || (req.method === "POST" && req.headers["sec-fetch-site"] === "cross-site")) return failure(403, "forbidden");
  const token = req.params.token;
  const post = req.method === "POST";
  if (!req.player) {
    // The sign-in page says nothing of whether this link is any good; it only remembers which link, for ten minutes, for the way back.
    if (!(await req.limit("iv-anon", req.ip ?? "-", 30))) return failure(429, "too many requests");
    return signIn(post ? 401 : 200, TOKEN.test(token) ? { cookies: [retCookie(token, 600)] } : {});
  }
  const k = await keys(deps);
  if (!k) return failure(503, "closed");
  if (!TOKEN.test(token)) return failure(404, "not found");
  if (post && !/^application\/x-www-form-urlencoded\b/i.test(req.headers["content-type"] ?? "")) return failure(415, "unsupported");
  if (req.body.length > MAX_BODY) return failure(413, "too large");
  const got = await relay(deps, k, req.player.did, post ? "POST" : "GET", `/${token}${sub ? `/${sub}` : ""}`, req.body);
  if (!got) return LATER("The house isn't answering just now");
  return answer(got, token);
}

// File one request for lefford and wait (up to about 20 s) for its answer.
async function relay(deps, k, did, method, tail, body) {
  const { db, clock } = deps;
  const id = randomBytes(12).toString("base64url");
  const exp = clock.now() + LIFE;
  const b64 = body.toString("base64");
  const sig = mac(k.down, [id, did, exp, method, tail, sha(body)]);
  await db.put({ pk: "iv#q", sk: `${String(exp).padStart(12, "0")}#${id}`, id, did, exp, method, tail, body: b64, sig, expires_at: exp });
  const polls = deps.interview?.polls ?? 50;
  for (let i = 0; i < polls; i++) {
    const r = await db.get(`iv#r#${id}`, "r");
    if (r) {
      await db.delete(`iv#r#${id}`, "r");
      return r;
    }
    await (deps.interview?.sleep ?? sleep)(deps.interview?.gapMs ?? 400);
  }
  return null;
}

// A policy is passed on only if every directive is one we know, with nothing in it but 'none', 'self', a sha256 hash, and data: for images.
const SRC = /^(?:'none'|'self'|'sha256-[A-Za-z0-9+/]{43}='|data:)$/;
const DIRS = new Set(["default-src", "style-src", "script-src", "img-src", "connect-src", "form-action", "base-uri", "frame-ancestors"]);
export function strictCsp(csp) {
  if (typeof csp !== "string" || csp.length > 600 || !csp.startsWith("default-src 'none'")) return false;
  const seen = new Set();
  for (const d of csp.split(";")) {
    const [name, ...srcs] = d.trim().split(/\s+/);
    if (!DIRS.has(name) || seen.has(name) || !srcs.length || !srcs.every((x) => SRC.test(x) && (x !== "data:" || name === "img-src"))) return false;
    seen.add(name);
  }
  return true;
}

// A page of another site (a build, a sibling on this domain) can make his browser send his cookie in the background: SameSite cannot tell
// the same site from the same origin. Only his own page and a top-level tap on a link may reach these routes; a browser that sends no
// Sec-Fetch-Site (an old one, curl) passes, and the exact Origin and the link still stand.
const background = (h) => {
  const site = h["sec-fetch-site"];
  if (site === undefined || site === "same-origin" || site === "none") return false;
  return !(site === "cross-site" && h["sec-fetch-mode"] === "navigate" && h["sec-fetch-dest"] === "document");
};

// Lefford's answer as a response: status from a short list, our own headers, a CSP only if it is strict, a redirect only to the same link.
function answer(r, token) {
  const ok = [200, 204, 303, 400, 404, 405, 410, 413, 429].includes(r.status);
  const strict = strictCsp(r.csp);
  if (!ok) return LATER("The house sent something odd");
  const headers = { ...HEAD, "content-security-policy": strict ? r.csp : SAFE_CSP };
  if (r.status === 303) return { status: 303, headers: { ...headers, location: `${BASE}/s/${token}` } };
  if (r.status === 204) return { status: 204, headers };
  return { status: r.status, headers, body: Buffer.from(r.body ?? "", "base64").toString("utf8") };
}

const page = (sub) => (req, deps) => visit(req, deps, sub);

// Where the sign-in lands (CloudFront sends "/" here): the link that was open, if the cookie still says which. Never a place the cookie names.
async function resume(req) {
  if (!ours(req)) return failure(404, "not found");
  if (background(req.headers)) return failure(403, "forbidden");
  const t = req.cookies?.[RET_COOKIE];
  if (!req.player) return signIn(200);
  if (typeof t === "string" && TOKEN.test(t)) return { status: 302, headers: { location: `${BASE}/s/${t}` }, cookies: [retCookie("", 0)] };
  return html(200, `<p class=state>Signed in</p><p class=fine>Open the link from your message.</p>${SIGN_OUT}`);
}

// Sign out: the platform's own logout (the session and its pointer deleted, the cookie cleared), as a form post that works with no script.
async function signout(req, deps) {
  if (!ours(req) || background(req.headers) || req.headers["sec-fetch-site"] === "cross-site") return failure(ours(req) ? 403 : 404, ours(req) ? "forbidden" : "not found");
  const out = await authRoutes.find(([m, p]) => m === "POST" && p.endsWith("/auth/logout"))[2](req, deps);
  return { status: 303, headers: { location: `${BASE}/resume` }, cookies: out.cookies };
}

// What lefford sent: the signature over its method, path, time, nonce and body, a time near ours, a nonce not seen before.
async function lefford(req, deps, work) {
  if (!ours(req)) return failure(404, "not found");
  const k = await keys(deps);
  if (!k) return failure(503, "closed");
  const { ["x-iv-ts"]: ts, ["x-iv-nonce"]: nonce, ["x-iv-sig"]: sig } = req.headers;
  const now = deps.clock.now();
  if (req.body.length > MAX_ANSWER * 2 || !/^\d{9,12}$/.test(ts ?? "") || Math.abs(now - Number(ts)) > SKEW || !NONCE.test(nonce ?? "")) return failure(403, "forbidden");
  if (!same(sig, mac(k.up, [req.method, req.path, ts, nonce, sha(req.body)]))) return failure(403, "forbidden");
  if (!(await deps.db.put({ pk: "iv#n", sk: nonce, expires_at: now + 2 * SKEW + 5 }, { ifAbsent: true }))) return failure(403, "forbidden");
  return work(req, deps, now);
}

// The waiting requests, at most five; each is taken off the queue as it is handed over.
async function pull(req, { db }, now) {
  const items = await db.query("iv#q", { limit: 5 });
  const out = [];
  for (const it of items) {
    await db.delete("iv#q", it.sk);
    if (it.exp > now) out.push({ id: it.id, did: it.did, exp: it.exp, method: it.method, tail: it.tail, body: it.body, sig: it.sig });
  }
  return { status: 200, body: { items: out } };
}

// One answer: { id, status, csp?, body (base64) }. Kept for the request's waiter, which deletes it; the first answer for an id wins.
async function push(req, { db }, now) {
  let a;
  try {
    a = JSON.parse(req.body.toString("utf8"));
  } catch {
    return failure(400, "bad request");
  }
  const ok = a && typeof a === "object" && ID.test(a.id ?? "") && Number.isInteger(a.status) && typeof a.body === "string" && a.body.length <= MAX_ANSWER && (a.csp === undefined || typeof a.csp === "string");
  if (!ok) return failure(400, "bad request");
  await db.put({ pk: `iv#r#${a.id}`, sk: "r", status: a.status, csp: a.csp ?? "", body: a.body, expires_at: now + 60 }, { ifAbsent: true });
  return { status: 204 };
}

export function registerInterview(platform) {
  const url = (p) => `${BASE}/${p}`;
  platform.route("GET", url("s/:token"), page(""), { auth: "optional" });
  platform.route("POST", url("s/:token/go"), page("go"), { auth: "optional", form: true });
  platform.route("POST", url("s/:token/save"), page("save"), { auth: "optional", form: true });
  platform.route("GET", url("resume"), resume, { auth: "optional" });
  platform.route("POST", url("signout"), signout, { auth: "optional", form: true });
  // form: no X-Platform asked (CloudFront forwards ten headers and has no room for it); the exact Origin and the signature are.
  platform.route("POST", url("lefford/pull"), (req, deps) => lefford(req, deps, pull), { form: true });
  platform.route("POST", url("lefford/push"), (req, deps) => lefford(req, deps, push), { form: true });
}
