// The app platform's Lambda entry point (function URL behind CloudFront at
// /_platform/*). Stage 1 starts with a stub: every request is 503 until the
// request core lands.
export async function handler(_event) {
  return {
    statusCode: 503,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: "platform off" }),
  };
}
