// The fetcher Lambda's entry logic. The fetcher has no function URL: only the
// data gate invokes it directly with { data_fetch: { source, params, member, wait } }.
// Anything else (including an event shaped like a function URL request) gets
// a fixed refusal. The real dependencies are built in fetcher-main.mjs, the
// bundle's entry, so this file imports nothing from AWS and tests can use it.

const NOT_LISTED = Object.freeze({ ok: false, reason: "not_listed" });

/** A Lambda handler over the fetcher makeFetcher() builds on first use. */
export function createFetcherHandler({ makeFetcher }) {
  let fetcher;
  return async function handler(event) {
    if (event === null || typeof event !== "object" || Array.isArray(event)) return NOT_LISTED;
    if (Object.hasOwn(event, "requestContext")) return NOT_LISTED; // a function URL or API event is never a fetch request
    const req = Object.hasOwn(event, "data_fetch") ? event.data_fetch : undefined;
    if (req === null || typeof req !== "object" || Array.isArray(req)) return NOT_LISTED;
    if (typeof req.source !== "string") return NOT_LISTED;
    fetcher ??= makeFetcher();
    try {
      const r = await fetcher.refresh({
        source: req.source,
        params: typeof req.params === "string" ? req.params : undefined,
        member: req.member === true,
      });
      return r.ok === true ? { ok: true, fetched_at: r.fetched_at } : { ok: false, reason: r.reason };
    } catch {
      return { ok: false, reason: "internal" };
    }
  };
}
