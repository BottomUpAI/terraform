import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);

// src/handler.mjs
async function handler(_event) {
  return {
    statusCode: 503,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: "platform off" })
  };
}
export {
  handler
};
