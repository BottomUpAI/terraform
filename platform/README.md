# The app platform

The Lambda behind `/_platform/*` on every `<name>.build.bitterbridge.net` build. Terraform for it is in `../apps.tf` and `../build.tf`.

`src/handler.mjs` turns each function URL request into a platform request for `src/app.mjs`, the request core. Every request passes the same checks, in order, before any call runs: the origin secret (`X-Origin-Verify`; the function URL is public), the config and platform flag, the app's registry entry (the app is `x-akmon-app`, which CloudFront sets from the host), the app's on switch, `Origin` and `X-Platform: 1` on state-changing calls, the session on signed-in calls, and the rate limits. Anything that can't be read (SSM, S3, the table) refuses the request. Calls register with `platform.route(method, pattern, fn, { auth, mutating })`. The SDK clients are built only in `handler.mjs`; the rest sees small adapters, and the tests use the fakes in `test/fakes.mjs`.

Bluesky is `src/bsky.mjs`: `GET /_platform/v1/bsky/moots` and `/bsky/posts`, read from the public AppView (`https://public.api.bsky.app/xrpc/`, no token, every call with a timeout) and kept 24 hours in the player's partition. A moot is known to the page only by an opaque per-app `ref`; mute and block lists are used once at login and never stored, and at each login the player's creatures of anyone no longer in the list are deleted.

The data layer is `src/db.mjs` (`dynamoDb` and `memoryDb`). `test/db.contract.mjs` is the one contract both must meet. Set `DDB_ENDPOINT` (for example `http://localhost:8000`, with `docker run -p 8000:8000 amazon/dynamodb-local`) to run it on a real DynamoDB API as well; CI does. Without it, the DynamoDB adapter runs only against an in-memory stand-in client, which is not a DynamoDB.

## Build and test

```sh
npm ci --prefix platform
npm test --prefix platform
npm run build --prefix platform   # src/handler.mjs -> dist/handler.mjs (esbuild, ESM, node22)
```

`dist/handler.mjs` is committed. Terraform zips `dist/` (`archive_file`), so one apply ships the infrastructure and the code together. Rebuild after every change to `src/` and commit both; CI rebuilds and fails if `dist/` differs from the source. The AWS SDK is left out of the bundle because the Lambda runtime provides it.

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
