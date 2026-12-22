// One JSON line per event, with only these fields. Nothing a player wrote, no
// prompts, posts, handles or IPs, ever reaches the logs.
const FIELDS = ["at", "app", "did", "call", "status", "ms", "cost_usd", "outcome"];

export function log(fields) {
  const out = {};
  for (const k of FIELDS) {
    if (fields && Object.hasOwn(fields, k) && fields[k] !== undefined) out[k] = fields[k];
  }
  console.log(JSON.stringify(out));
}
