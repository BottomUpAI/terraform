# The app platform

The Lambda behind `/_platform/*` on every `<name>.build.bitterbridge.net` build. Terraform for it is in `../apps.tf` and `../build.tf`.

`src/handler.mjs` turns each function URL request into a platform request for `src/app.mjs`, the request core. Every request passes the same checks, in order, before any call runs: the origin secret (`X-Origin-Verify`; the function URL is public), the config and platform flag, the app's registry entry (the app is `x-akmon-app`, which CloudFront sets from the host), the app's on switch, `Origin` and `X-Platform: 1` on state-changing calls, the session on signed-in calls, and the rate limits. Anything that can't be read (SSM, S3, the table) refuses the request. Calls register with `platform.route(method, pattern, fn, { auth, mutating })`. The SDK clients are built only in `handler.mjs`; the rest sees small adapters, and the tests use the fakes in `test/fakes.mjs`.

Bluesky is `src/bsky.mjs`: `GET /_platform/v1/bsky/moots` and `/bsky/posts`, read from the public AppView (`https://public.api.bsky.app/xrpc/`, no token, every call with a timeout) and kept 24 hours in the player's partition. A moot is known to the page only by an opaque per-app `ref`; mute and block lists are used once at login and never stored, and at each login the player's creatures of anyone no longer in the list are deleted.

Login is `src/auth.mjs`. Each app is its own confidential OAuth client (`private_key_jwt`, DPoP), with its client ID at `https://<name>.build.bitterbridge.net/_platform/oauth/client-metadata.json` and its public key at `/_platform/oauth/jwks.json`. The ES256 signing key is made on first use and kept as a SecureString at `KEYS_PREFIX<name>` (`src/keys.mjs`; `PutParameter` without overwrite, so two Lambdas racing end up with one key). `GET /_platform/v1/auth/login?handle=` resolves the handle to a DID first; a DID not on the app's allowlist is `403 not invited`, with nothing stored. The callback checks the DID that signed in against the allowlist again, reads the player's direct mutes (`getMutes`, at most 20 pages; more is a 503) and their own view of each candidate moot (`getProfiles`, through the PDS: muted directly or by a list, blocking directly or by a list, blocked by), hands them to `refreshMoots`, sets the `__Host-akmon_session` cookie (7 days) and signs the token out. The whole callback has a 50-second deadline, under CloudFront's 60-second wait for the platform origin (`build.tf`); past it the answer is 503 with no session written, and the token is still signed out. Every fetch the OAuth client makes (DID documents, server metadata, PAR, token, revocation and the authenticated reads) goes through the SSRF guard from `@atproto-labs/fetch-node` (public unicast addresses only, every redirect hop checked, a timeout and a size cap), as does handle resolution. The scope is `atproto` plus `rpc:` permissions for just those two AppView calls, and no refresh token is asked for. While a login is in flight the OAuth client's state and session live in the table for at most 10 minutes (`src/oauth-stores.mjs`: `oauth#state#<state>` / `app#<name>`, and `oauth#session#<name>#<did>` / `oauth`); the session item is deleted when the token is signed out. A session whose DID has since left the allowlist is 401 on every signed-in call. `GET /_platform/v1/me` and `POST /_platform/v1/auth/logout` are there too.

AI is `src/ai.mjs`, through the app's recipes only: `POST /_platform/v1/ai/run {recipe, ref?, params?}`, `GET /_platform/v1/ai/jobs/<id>` and `GET /_platform/v1/ai/budget`. A run checks the recipe, its params (each one of the recipe's choices) and its ref, reuses a finished result for the same recipe, template, ref and params when there is one (free, and 30 more days), and otherwise needs the OpenAI key (`unset`, missing or unreadable is `503 AI is off`), takes the player's one-job lock (`lock#ai`, 10 minutes), reserves the meter (`src/meter.mjs`) and invokes the function again, async, with `{ worker: "ai", app, did, job }`. The worker claims the job once, makes the motif step (the moot's avatar, read from `https://cdn.bsky.app/` only and never kept, to the text model; for a person or a child only the colors are kept) or the themes step (the player's posts to the text model; only the themes go on), fills the recipe, appends the fixed safety rules, and calls the image model with text only or the Responses API with `store: false` and no tools. It settles the meter once on the usage OpenAI reports, ends the job and frees the lock. OpenAI is `src/openai.mjs` (fetch, a timeout per call, two endpoints only). Generated images are `src/media.mjs`: `media/<app>/<sha256(did)[:16]>/<id>.png` in the bucket, served only to their player at `GET /_platform/v1/media/<id>`.

The data layer is `src/db.mjs` (`dynamoDb` and `memoryDb`). `test/db.contract.mjs` is the one contract both must meet. Set `DDB_ENDPOINT` (for example `http://localhost:8000`, with `docker run -p 8000:8000 amazon/dynamodb-local`) to run it on a real DynamoDB API as well; CI does. Without it, the DynamoDB adapter runs only against an in-memory stand-in client, which is not a DynamoDB.

## Build and test

```sh
npm ci --prefix platform
npm test --prefix platform
npm run build --prefix platform   # src/handler.mjs -> dist/handler.mjs (esbuild, ESM, node22)
```

`dist/handler.mjs` is committed. Terraform zips `dist/` (`archive_file`), so one apply ships the infrastructure and the code together. Rebuild after every change to `src/` and commit both; CI rebuilds and fails if `dist/` differs from the source. The AWS SDK is left out of the bundle because the Lambda runtime provides it. The SSRF guard (OAuth client and handle resolver) carries undici 6, 7 and 8; the bundle keeps only 6, which matches the `nodejs22.x` runtime, and on any other runtime the guard refuses instead of running unguarded (`build.mjs`).

## What the Lambda gets

Environment, set in `apps.tf`:

| Variable | Value |
|---|---|
| `TABLE` | the DynamoDB table `apps-platform` |
| `BUCKET` | `apps.build.bitterbridge.net` (`registry/<name>.json`, `media/`) |
| `DOMAIN` | `build.bitterbridge.net` |
| `CONFIG_PARAM` | `/apps/config`: `apps_config` plus the fixed `ceilings` |
| `OPENAI_KEY_PARAM` | `/apps/openai-api-key`, put by hand (below); Terraform never manages it |
| `ORIGIN_SECRET_PARAM` | `/apps/origin-secret`, the value CloudFront sends as `X-Origin-Verify` |
| `REF_SECRET_PARAM` | `/apps/ref-secret` |
| `KEYS_PREFIX` | `/apps/keys/`, where the platform keeps each app's key |
| `IMAGE_MODEL`, `IMAGE_QUALITY` | `gpt-image-2.6-flare`, `medium` |
| `TEXT_MODEL` | the cheapest current OpenAI model with image input on the Responses API |
| `PRICES` | JSON, dollars per million tokens: `text_in`, `text_out`, `image_in` (the image model's text input), `image_out` |

The role can read `/apps/*`, write only `/apps/keys/*`, use the table, read `registry/*`, read and write `media/*`, invoke itself (for AI jobs) and write its logs. Nothing else.

## The OpenAI key (at rollout)

Terraform names `/apps/openai-api-key` but never creates or reads it, so the key is never in Terraform state or a plan. Put it once at rollout, and again to rotate it, with AWS credentials that can write `/apps/*`:

```sh
aws ssm put-parameter --region us-east-1 --name /apps/openai-api-key \
  --type SecureString --overwrite --value "$OPENAI_API_KEY"
```

Use the `apps` project's own key. Until the parameter exists, the platform can't read it and every AI call fails closed.
