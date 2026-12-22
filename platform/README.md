# The app platform

The Lambda behind `/_platform/*` on every `<name>.build.bitterbridge.net` build. Terraform for it is in `../apps.tf` and `../build.tf`.

`src/handler.mjs` turns each function URL request into a platform request for `src/app.mjs`, the request core. Every request passes the same checks, in order, before any call runs: the origin secret (`X-Origin-Verify`; the function URL is public), the config and platform flag, the app's registry entry (the app is `x-akmon-app`, which CloudFront sets from the host), the app's on switch, `Origin` and `X-Platform: 1` on state-changing calls, the session on signed-in calls, and the rate limits. Anything that can't be read (SSM, S3, the table) refuses the request. Calls register with `platform.route(method, pattern, fn, { auth, mutating })`. The SDK clients are built only in `handler.mjs`; the rest sees small adapters, and the tests use the fakes in `test/fakes.mjs`.

Bluesky is `src/bsky.mjs`: `GET /_platform/v1/bsky/moots` and `/bsky/posts`, read from the public AppView (`https://public.api.bsky.app/xrpc/`, no token, every call with a timeout) and kept 24 hours in the player's partition. A moot is known to the page only by an opaque per-app `ref`. The moot list's handles, display names and avatars are the profile views the follows answer already carries; nothing else is read for them. Blocks, both directions, come from the public `app.bsky.graph.getRelationships` (`actor` the player, `others` 30 candidates a call, 4 calls at once, every candidate asked, under the login's deadline): a candidate with `blocking`, `blockedBy`, `blockingByList` or `blockedByList` set is left out, and so is one answered as not found (it can't be shown, and it can't be shown not to block). Block state is used once at login and never stored. That read fails closed: an answer that isn't an object, whose `actor` isn't the player, whose `relationships` isn't an array, with an item that is neither a relationship nor a not-found actor, a block field present but not a string, a DID not asked, a DID asked and missing, or the player not found, fails the login (503, no session, nothing deleted). Mutes are private to the player and are not read. At each login the player's creatures of anyone no longer a mutual, now blocked either way, not found or hidden are deleted. An AppView answer that isn't the expected shape (the list missing or not an array, an item without a DID, a feed item without a post) is an error, never an empty list: the login is 503 with nothing deleted, and posts are 502 with nothing cached. Follows and followers are read up to 20 pages of 100 each; when either stops at that bound with more to read, absence from it proves nothing, so that login deletes only the creatures of candidates seen blocked, not found or hidden.

`GET /_platform/v1/bsky/moots` answers the list **closest first**: the moots the player interacts with most come first, and the 50 stored are the 50 closest that can be shown (picked after the blocks, hides and labels above). Closeness is `src/closeness.mjs`, read at login from the player's own public records only, with no token and no new permission: the player's DID document (`https://plc.directory/<did>`, or `https://<host>/.well-known/did.json` for a plain-host `did:web`) names their PDS (`#atproto_pds`, an `https:` endpoint), and `com.atproto.repo.listRecords` there reads their likes (1 a like of a moot's record), reposts (2), and posts: a reply 3 to the parent's author and 1 to the root's when that is someone else, a quote 2, a mention 3 (each moot once a post). Each counts in full up to 30 days old, half to 90 days, a quarter to 180 days, and not at all after, by the record's `createdAt` (one more than 10 minutes ahead, or not a date, is skipped). Each collection is read newest first, 100 a page, at most 10 pages, until a page has nothing in the window; the three are read at once, while the blocks are read, for at most 15 seconds, and never past 10 seconds before the login's 50-second deadline, so the steps after them keep that time (with less than that left when they would start, they read nothing). Closeness stops at that bound whether or not its reads do. Only mutuals score, never the player; ties, and every moot with no score, keep the follows order. Those reads go through the same SSRF guard as the OAuth client's, with no redirects at all, a timeout and a 4 MiB cap (cut while the body streams), and may fetch only a DID document or `listRecords` for those three collections. Closeness is never why a login fails: when the PDS doesn't resolve, a read fails or is malformed, its time runs out, or there was no time for it, the login logs one `closeness_unavailable` line (no DID, handle or host) and goes on with what was read, or the follows order. No score is stored, answered or logged; only the order of the list shows it.

Instead of mutes, a player hides moots in the app. `POST /_platform/v1/bsky/moots/<ref>/hide` (signed in, `Origin` and `X-Platform: 1`) first writes a `hidden#<ref>` item in the player's partition (`{ hidden_at }`, keyed by the per-app ref only: no DID and no hash of one; no expiry), then deletes its creatures, jobs, media and motif (as a login drops a moot). It never writes the stored moot list (only a login does, so a hide can't undo what a login running at the same moment dropped); from the moment the hidden item exists, the moot is out of every answer. The hidden items decide, not the stored list: `GET /bsky/moots` and every ref lookup (`ai/run`, the AI worker) leave out a hidden ref whatever the list says, so two hides at once, or a login that read the hidden list just before a hide, can't bring a hidden moot back. Every later login leaves hidden moots out before the 50 are picked and deletes anything made for them since. A job for the moot that ends after the hide takes back what it made (its motif, gen and media items, its media object and the job item), as it does when `DELETE /me` erases it mid-run. `DELETE /_platform/v1/bsky/moots/hidden` deletes every `hidden#` item; the moots come back at the next login. A player hides at most 2,000 moots per app, counted from the stored items on every hide, so hides at the same moment can pass it by a few, as with the store limits. The ref is an HMAC under the ref secret (`REF_SECRET_PARAM`), so rotating that secret in effect unhides every hidden moot for every player (the old items match nothing, though they still count toward the 2,000 until unhide-all), and it also drops every player's creatures at their next login, since every ref changes. Both are erased with the partition by `DELETE /_platform/v1/me` and `purge-app.mjs`. Their answers, exactly:

| Call | Answer | When |
| --- | --- | --- |
| `POST /bsky/moots/<ref>/hide` | `204`, no body | hidden now, or already hidden (it deletes again) |
| | `404 {"error":"unknown ref"}` | the ref is not 16 of `A-Za-z0-9_-`, or not in the stored list and not hidden |
| | `401 {"relogin":true}` | no stored list (expired, or never made): log in again |
| | `409 {"error":"too many hidden"}` | 2,000 already hidden and this one isn't |
| `DELETE /bsky/moots/hidden` | `204`, no body | every hidden moot unhidden (none is fine) |
| both | `403 {"error":"forbidden"}` | the manifest doesn't use `bsky.moots`, or no same-site `Origin` and `X-Platform: 1` |
| | `401 {"error":"not signed in"}` | no live session |
| | `503 {"error":"platform unavailable"}` | a table or bucket failure |

Login is `src/auth.mjs`. Each app is its own confidential OAuth client (`private_key_jwt`, DPoP), with its client ID at `https://<name>.build.bitterbridge.net/_platform/oauth/client-metadata.json` and its public key at `/_platform/oauth/jwks.json`. The ES256 signing key is made on first use and kept as a SecureString at `KEYS_PREFIX<name>` (`src/keys.mjs`; `PutParameter` without overwrite, so two Lambdas racing end up with one key). `GET /_platform/v1/auth/login?handle=` resolves the handle to a DID first; a DID not on the app's allowlist is `403 not invited`, with nothing stored. Login also sets `__Host-akmon_login` (HttpOnly, Secure, SameSite=Lax, 10 minutes), a fresh random nonce whose hash rides in the OAuth app state; with PAR the OAuth `state` isn't known before the redirect, so the binding is checked once the OAuth client's callback returns. A callback whose browser doesn't bring the nonce back is `400 login failed` with nothing written (no session, no pointer, no moots, no AppView reads), and its token is still signed out; this is what stops a login CSRF. Every callback answer clears the cookie, and CloudFront forwards it to the platform (`build.tf`). The scope is `atproto` alone: the sign-in screen proves who the player is and asks for no data permission, and no refresh token is asked for. The token is used for nothing: the callback makes no authenticated read. It checks the DID that signed in against the allowlist again, reads the moots and their blocks from the public AppView (above), puts them closest first from the player's own public records (above; never a reason to fail) and hands them to `refreshMoots`, writes the account and the `__Host-akmon_session` cookie (7 days) and signs the token out. The whole callback has a 50-second deadline, under CloudFront's 60-second wait for the platform origin (`build.tf`); past it the answer is 503 with no session written, and the token is still signed out. Every fetch the OAuth client makes (DID documents, server metadata, PAR, token and revocation) and every closeness read goes through the SSRF guard from `@atproto-labs/fetch-node` (public unicast addresses only, every redirect hop checked, a timeout and a size cap), as does handle resolution. Each failure the login catches is logged as a fixed code (`reason`, from the table in `src/log.mjs`: `scope_refused`, `par_failed`, `token_failed`, `resolve_failed`, `state_unknown`, `state_mismatch`, `deadline`, `appview_malformed`, `relationships_failed`, `closeness_unavailable` and a few more), derived from the error's class or the step that failed, never from its message. While a login is in flight the OAuth client's state and session live in the table for at most 10 minutes (`src/oauth-stores.mjs`: `oauth#state#<state>` / `app#<name>`, and `oauth#session#<name>#<did>` / `oauth`); the session item is deleted when the token is signed out. A session whose DID has since left the allowlist is 401 on every signed-in call. `GET /_platform/v1/me` and `POST /_platform/v1/auth/logout` are there too.

AI is `src/ai.mjs`, through the app's recipes only: `POST /_platform/v1/ai/run {recipe, ref?, params?}`, `GET /_platform/v1/ai/jobs/<id>` and `GET /_platform/v1/ai/budget`. A run checks the recipe, its params (each one of the recipe's choices) and its ref, reuses a finished result for the same recipe, template, ref and params when there is one (free, and 30 more days), and otherwise needs the OpenAI key (`unset`, missing or unreadable is `503 AI is off`), takes the player's one-job lock (`lock#ai`, 10 minutes), reserves the meter (`src/meter.mjs`) and invokes the function again, async, with `{ worker: "ai", app, did, job }`. The worker claims the job once, makes the motif step (the moot's avatar, read from `https://cdn.bsky.app/` only and never kept, to the text model; for a person or a child only the colors are kept) or the themes step (the player's posts to the text model; only the themes go on), fills the recipe, appends the fixed safety rules, and calls the image model with text only or the Responses API with `store: false` and no tools. It settles the meter once on the usage OpenAI reports, ends the job and frees the lock. OpenAI is `src/openai.mjs` (fetch, a timeout per call, two endpoints only). Generated images are `src/media.mjs`: `media/<app>/<sha256(did)[:16]>/<id>.png` in the bucket, served only to their player at `GET /_platform/v1/media/<id>`.

The store is `src/store.mjs`: `GET /_platform/v1/store`, and `GET`, `PUT` and `DELETE /_platform/v1/store/<key>`, JSON values per app and per player, at `store#<key>#v<NNNN>` in the player's partition. A value carries the `store_version` that wrote it, and the visible one is the highest version between the manifest's `store_since` and `store_version`, so a `reset` hides older values, a `migrate` keeps them readable, and a rollback across a bump hides newer ones; a hidden value is kept 30 days from when a read sees it (moving the window back within that time brings it back). Values live 90 days from last use. `DELETE` removes only the visible version, so under a `migrate` it can bring an older value back into view. Keys are `^[a-z0-9_-]{1,64}$`; a value is at most 64 KB, and a player has at most 200 keys and 1 MB per app, counted from the stored items on every `PUT` (two `PUT`s at the same moment can both pass, by at most 64 KB each, and every later one is refused). Any table failure is 503. `GET /_platform/v1/me` reports the version of the player's visible data as `data_version`.

`DELETE /_platform/v1/me` (`src/erase.mjs`) deletes everything the app holds about the player: the media objects under `media/<app>/<sha256(did)[:16]>/`, the player's partition (store, account, moots, hidden moots, posts, jobs, creatures, motifs) and every session the player has in that app (each login leaves a pointer to its session in the partition), then clears the cookie. The day's meter and the running-job lock are never deleted (the partition delete skips them), so erasing, even two erases at once or one that fails part way, is no way round the daily caps; they hold no content and expire within 3 days. An AI job running at the time writes nothing back: its end needs the job item, and when that is gone the worker deletes what it wrote.

The data layer is `src/db.mjs` (`dynamoDb` and `memoryDb`). `test/db.contract.mjs` is the one contract both must meet. Set `DDB_ENDPOINT` (for example `http://localhost:8000`, with `docker run -p 8000:8000 amazon/dynamodb-local`) to run it on a real DynamoDB API as well; CI does. Without it, the DynamoDB adapter runs only against an in-memory stand-in client, which is not a DynamoDB.

## Build and test

```sh
npm ci --prefix platform
npm test --prefix platform
npm run build --prefix platform   # src/handler.mjs -> dist/handler.mjs (esbuild, ESM, node22)
```

The lockfile has zod 3.25.76 (through `@atproto/oauth-client-node`), which GHSA-mrhx-c7xc-m3w5 lists (memory exhaustion validating oversized collections, fixed only in zod 4.6.6, a major the OAuth client isn't built for). What reaches zod is bounded: a stranger can make it see at most the first line of a handle's `/.well-known/atproto-did` (a string, under the resolver's 10 KB cap; DNS TXT records are not parsed by zod), and a callback with a state the platform didn't issue is refused before any fetch or schema. DID documents, server metadata, PAR and token answers are validated only for allowlisted players (login checks the allowlist before `authorize`), each capped at 4 MB by the guarded fetch. The worst case is an allowlisted player's own server running that one login out of memory. Upgrade when the client moves to a fixed zod.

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
| `REF_SECRET_PARAM` | `/apps/ref-secret`; rotating it changes every moot ref, which unhides every hidden moot and drops creatures at the next login |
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

## Runbook

Every switch below takes effect within a minute: the platform caches the config and the registry for 60 seconds per warm Lambda.

**Kill one app.** Set `"enabled": false` for the app in `APPS_CONFIG` and apply. Every `/_platform` call for it answers 410, and the page shows "closed". Its data stays until it expires or is purged.

**Kill AI everywhere.** Delete the OpenAI key, or set it to `unset`:

```sh
aws ssm delete-parameter --region us-east-1 --name /apps/openai-api-key
# or
aws ssm put-parameter --region us-east-1 --name /apps/openai-api-key \
  --type SecureString --overwrite --value unset
```

Every new AI run answers `503 AI is off` before anything is reserved. Apps carry on with what they have; finished creatures and texts are still served. Put the key back (above) to turn AI on again.

**Kill the platform.** Set `"platform_enabled": false` in `APPS_CONFIG` and apply. Every `/_platform` call for every app answers 503.

**Purge one app** (`kill --purge`). Kill it first (`enabled: false`), so nothing writes while the purge runs. Then, with AWS credentials that can scan and write the table and list and delete `media/` in the bucket (the Lambda's own role can't scan):

```sh
TABLE=apps-platform BUCKET=apps.build.bitterbridge.net \
  node platform/scripts/purge-app.mjs <name>
```

It deletes every player partition of the app (`app#<name>/player#*`), every session for it, its in-flight OAuth items and every object under `media/<name>/`, and prints the counts. It is safe to run again. It does not delete `registry/<name>.json`, which the deploy pipeline owns (remove the app's folder from the builds repo for that), nor the app's signing key at `/apps/keys/<name>` in SSM (an app that comes back keeps its OAuth client identity; delete the parameter by hand if it never will), nor the month's spend for the app (`meter#month#<YYYY-MM>` / `app#<name>`), so a purge never resets a budget.

**Clear a tripped meter.** A settle that cost more than its reserve sets `meter#tripped`, and every AI call is refused until it is cleared by hand. Read the item first (it says which app, kind and amounts), deal with the cause, then delete it:

```sh
aws dynamodb get-item --region us-east-1 --table-name apps-platform \
  --key '{"pk": {"S": "meter#tripped"}, "sk": {"S": "all"}}'
aws dynamodb delete-item --region us-east-1 --table-name apps-platform \
  --key '{"pk": {"S": "meter#tripped"}, "sk": {"S": "all"}}'
```
