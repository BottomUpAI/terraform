# The app platform

The Lambda behind `/_platform/*` on every `<name>.build.bitterbridge.net` build. Terraform for it is in `../apps.tf` and `../build.tf`.

Stage 1 starts as a stub: every request answers 503 `{"error":"platform off"}`.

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
| `OPENAI_KEY_PARAM` | `/apps/openai-api-key` (set by hand; Terraform writes `unset`) |
| `ORIGIN_SECRET_PARAM` | `/apps/origin-secret`, the value CloudFront sends as `X-Origin-Verify` |
| `REF_SECRET_PARAM` | `/apps/ref-secret` |
| `KEYS_PREFIX` | `/apps/keys/`, where the platform keeps each app's key |
| `IMAGE_MODEL`, `IMAGE_QUALITY` | `gpt-image-2.6-flare`, `medium` |
| `TEXT_MODEL` | the cheapest current OpenAI model with image input on the Responses API |
| `PRICES` | JSON, dollars per million tokens: `text_in`, `text_out`, `image_in` (the image model's text input), `image_out` |

The role can read `/apps/*`, write only `/apps/keys/*`, use the table, read `registry/*`, read and write `media/*`, invoke itself (for AI jobs) and write its logs. Nothing else.
