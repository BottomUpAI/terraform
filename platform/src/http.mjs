// HTTP plumbing: the Lambda function URL event in, the platform's request
// shape, responses, and the result shape the function URL expects back.
//
//   req: { method, path, query, headers (lowercased), cookies, body: Buffer, ip }
//   res: { status, headers, body: string | Buffer, cookies? }   (cookies: Set-Cookie values)
//
// A route returns { status, body?, headers?, cookies? }; an object body is sent as JSON.

const BASE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** A response; an object body becomes JSON. No Server header, ever. */
export function respond({ status, body, headers = {}, cookies } = {}) {
  const out = { ...BASE_HEADERS };
  let payload = "";
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    payload = body;
  } else if (body !== undefined) {
    out["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  delete out.server;
  const res = { status, headers: out, body: payload };
  if (cookies?.length) res.cookies = [...cookies];
  return res;
}

/** The platform's errors: a fixed sentence, never a detail from the failure. */
export const failure = (status, error) => respond({ status, body: { error } });

/** 503 "busy": the platform is fine but the table was busy a moment; the same request, tried again, will most likely work. Not "AI is off". */
export const busy = () => respond({ status: 503, body: { error: "busy" }, headers: { "retry-after": "1" } });

/** The viewer's IP from CloudFront-Viewer-Address ("ip:port", IPv6 too), or null. */
export function viewerIp(value) {
  if (typeof value !== "string") return null;
  const m = /^(.+):(\d{1,5})$/.exec(value.trim());
  return m ? m[1] : null;
}

function parseCookies(list) {
  const jar = Object.create(null);
  for (const c of Array.isArray(list) ? list : []) {
    const i = typeof c === "string" ? c.indexOf("=") : -1;
    if (i <= 0) continue;
    const name = c.slice(0, i).trim();
    // The first value wins when a name repeats.
    if (!(name in jar)) jar[name] = c.slice(i + 1).trim();
  }
  return jar;
}

/** A function URL event (payload 2.0) as a platform request. */
export function fromUrlEvent(event) {
  const headers = Object.create(null);
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = String(v);
  const query = Object.create(null);
  for (const [k, v] of new URLSearchParams(event.rawQueryString ?? "")) if (!(k in query)) query[k] = v;
  const raw = event.body ?? "";
  return {
    method: String(event.requestContext?.http?.method ?? "").toUpperCase(),
    path: String(event.rawPath ?? ""),
    query,
    headers,
    cookies: parseCookies(event.cookies),
    body: Buffer.from(raw, event.isBase64Encoded ? "base64" : "utf8"),
    ip: viewerIp(headers["cloudfront-viewer-address"]),
  };
}

/** A platform response as the function URL's result. */
export function toUrlResult(res) {
  const binary = Buffer.isBuffer(res.body);
  const out = {
    statusCode: res.status,
    headers: res.headers,
    body: binary ? res.body.toString("base64") : res.body,
    isBase64Encoded: binary,
  };
  if (res.cookies?.length) out.cookies = res.cookies;
  return out;
}

/**
 * A fetch Response's body as a Buffer, counting bytes as they arrive: past
 * `maxBytes` the stream is cancelled and it throws, whatever the headers said.
 */
export async function readCapped(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error("answer too large");
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("answer too large");
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}
