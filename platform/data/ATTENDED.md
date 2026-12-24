# Attended steps: live data (the fetcher and the gate)

Nothing here has been run. Each step is for a person at a terminal with the rights it names. Design: small-council `plans/live-data.md`. `<app>` is an app's name (its subdomain, `<app>.build.bitterbridge.net`, and its key in `APPS_CONFIG`); the examples use `aurora-desk`. The service answers `GET /_platform/v1/data/<source>?<params>` on every build host, only for apps listed in `data_apps` whose manifest `uses` the source (`data.<id>`). Until an app is listed it gets `403 {"error":"data not enabled"}`, so applying the infrastructure turns nothing on.

Never paste `APPS_CONFIG` into a chat, issue or log: it lists who may play.

## 1. Merge, and wait for green

1. Merge the platform pull request (adds `apps_data.tf`, the origin and behavior in `build.tf`, the `data_apps` check in `apps.tf`, `platform/data/`). Merge the builder pull request (small-council) **after** the apply in step 3, so no manifest names a source the deployed gate does not know.
2. The Continuous Integration run must be green: format, `terraform test`, the source-file validation, and "the two committed bundles match the source" (`platform/data/dist/gate` and `platform/data/dist/fetcher`).

## 2. Check the account's Lambda concurrency has room

The three functions reserve 25 (`apps-platform`) + 10 (gate) + 3 (fetcher) = 38. AWS always keeps 100 unreserved, so the account's limit must be at least 138. Read it:

```sh
aws lambda get-account-settings --region us-east-1 \
  --query '{limit: AccountLimit.ConcurrentExecutions, unreserved: AccountLimit.UnreservedConcurrentExecutions}'
```

Proceed only if `limit` is at least 138 (new accounts often start at 10, and some at 1,000). Today `unreserved` should be `limit - 25`; after the apply it is `limit - 38`, and must stay at least 100. If the limit is too low, **stop**: the apply would fail on the first reserved concurrency it cannot set, partway through. Ask for an increase (Service Quotas, "Concurrent executions") and wait for it; do not lower the reservations to fit (the test asserts 10 and 3).

## 3. Apply the infrastructure (no app is on yet)

1. Run Actions, "Apply/Plan Changes" on `main` with *apply* off and read the plan. Expected: only additions, nothing changed or destroyed. About 35 to add (the table, two roles and two policies, two log groups, two functions, one function URL and its two permissions, the cache, origin request and response headers policies, four alarms, the archive data sources) plus **one change in place**: `aws_cloudfront_distribution.build` (a new origin and a new behavior, before `/_platform/*`). Anything else (the SSM config, `apps-platform`, a role of the builds deploy role): stop.
2. Apply (or let the hourly apply run). A distribution update takes some minutes to reach the edge; wait until it says Deployed.
3. Check nothing else moved: `https://<any app>.build.bitterbridge.net/_platform/v1/me` still answers `401` and a build page still loads.

## 4. First checks (before any app is listed)

Use any app that exists, here `aurora-desk`. Every answer is plain JSON.

```sh
base=https://aurora-desk.build.bitterbridge.net/_platform/v1/data
curl -s -w '\n%{http_code}\n' "$base/quakes"                  # not listed: 403 {"error":"data not enabled"}
curl -s -w '\n%{http_code}\n' -X POST "$base/quakes"          # 403 from CloudFront (not an allowed method), no body from us
curl -s -w '\n%{http_code}\n' "$base/no-such-source"               # 403 until the app is listed (the app check comes before the source check)
curl -s -w '\n%{http_code}\n' https://aurora-desk.build.bitterbridge.net/_platform/v1/me   # 401, unchanged
```

Expected: `403 {"error":"data not enabled"}` for the first and third, `403` (CloudFront's own page) for the POST, `401` for `/me`. A `5xx` or `{"error":"platform unavailable"}` means the gate cannot read `/apps/config` or `/apps/origin-secret`: read the gate's log (`/aws/lambda/apps-data-gate`) before going on. Also look at the alarms (step 8): none should be in alarm; `apps-data-fetch-throttles` and the others sit at "OK" or "Insufficient data".

## 5. Turn on one app

The app's `app.json` `uses` must list the source (`data.<id>`; the builder does this). Then, in the working copy of the config:

```sh
umask 077; cfg="$(mktemp)"
aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
  --query Parameter.Value --output text | jq 'del(.ceilings)' > "$cfg"        # or start from the copy you keep
jq --arg a aurora-desk '.data_apps = ((.data_apps // []) + [$a] | unique)' "$cfg" > "$cfg.new" && mv "$cfg.new" "$cfg"
jq -e '(.data_apps|length) <= 64 and (.apps|has("aurora-desk"))' "$cfg"           # must print true
gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg"
gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg"
```

Then plan and apply as in `platform/ATTENDED.md`, section 1, steps 4 and 5: the plan must show exactly one change, `aws_ssm_parameter.apps_config` in place. The plan refuses a bad `data_apps` (not a list, a repeat, a bad name, more than 64). The config reaches the gate within 60 s of the apply (its cache) and the edge within 5 minutes.

## 6. Checks with curl, one source at a time

For each source in `platform/data/sources/` (read its `params`, and the manifest's `uses`), as the listed app:

```sh
base=https://aurora-desk.build.bitterbridge.net/_platform/v1/data
curl -s -D - "$base/<source>?<param>=<value>"          # 200, JSON {source, ok, stale, fetched_at, age_s, next_check_s, credit, licence, data}
curl -s -D - "$base/<source>?<param>=<value>"          # again at once: the same, `age` or `x-cache` shows Hit from cloudfront
```

The first request after a quiet time can answer `ok:false` (nothing fetched yet) or take up to 4 s while the gate waits for the fetcher; ask again after a few seconds. A `200` carries `cache-control: public, max-age=<= 300>` and `stale-if-error=600`; `ok:false` and stale answers carry `max-age=15`.

Each refusal, with the exact expected status and body (nothing from the request is echoed):

| Request | Expected |
|---|---|
| `GET .../<source>?bogus=1` (a name the source lacks, or a bad value, or a repeated param) | `400 {"error":"bad params"}`. CloudFront drops names no source declares, so a stranger's `?x=1` becomes a plain request: it is answered as if there was no query (a source with required params then says `400`). |
| `GET .../no-such-source` as the listed app | `404 {"error":"unknown source"}` |
| a listed app whose manifest lacks `data.<id>` | `403 {"error":"data not enabled"}` |
| an app not in `data_apps` | `403 {"error":"data not enabled"}` |
| `POST`, `PUT`, `DELETE` | `403` from CloudFront (the behavior allows GET and HEAD only; the gate's own `405 {"error":"method"}` is only reachable by calling the function URL directly) |
| `apps.<app>.enabled = false` | `410 {"error":"closed"}` |
| `platform_enabled = false` | `503 {"error":"closed"}` |
| the config unreadable | `503 {"error":"platform unavailable"}` |
| over the limiter or Lambda concurrency | `429 {"error":"busy"}` |
| a request that did not come through CloudFront (the function URL, no `X-Origin-Verify`) | refused; do not publish the function URL, and do not try it from a shared machine |

Check the list endpoints too (`.../stations`, `.../airports`, `.../gauges`: `{list, title, items}`), and a source the app's manifest does not name: `403`.

Check the table fills and stays small: `aws dynamodb scan --table-name apps-data-cache --select COUNT --region us-east-1` (rows are one per source and distinct parameters, plus short-lived locks and per-minute budget counters).

## 7. The off switches

Nothing is cached longer than 300 s at the edge, so each switch is fully in effect within the 60 s config cache + 300 s.

| Switch | How | Effect |
|---|---|---|
| One app | remove it from `data_apps` (step 5, in reverse), plan, apply | that app gets `403 {"error":"data not enabled"}` |
| One app, whole platform | `apps.<app>.enabled=false` / `platform_enabled=false`, apply | `410` / `503` for that app (and all its platform calls) / for every app |
| Emergency: stop all upstream fetching now | fetcher reserved concurrency to 0 (below) | no fetch is made; cached answers keep being served until they are stale, then `ok:false`; the throttle alarm rises (on purpose) |
| Emergency: stop the gate | gate reserved concurrency to 0 (below) | every data call is `5xx`/`429` at once; the platform's other paths are untouched |

Emergency stop and restore, console or CLI (no Terraform, no apply):

```sh
aws lambda put-function-concurrency --region us-east-1 --function-name apps-data-fetcher --reserved-concurrent-executions 0
# restore (Terraform's value; the next apply would put it back anyway):
aws lambda put-function-concurrency --region us-east-1 --function-name apps-data-fetcher --reserved-concurrent-executions 3
aws lambda get-function-concurrency --region us-east-1 --function-name apps-data-fetcher    # check: 3
```

For the gate the function name is `apps-data-gate` and the restored value is `10`. Any later Terraform apply restores both to 3 and 10, so a stop that must outlast an apply needs `data_apps` emptied as well.

## 8. Reading the alarms, watching the cost

The alarms (CloudWatch, `AWS/Lambda`; they notify no one unless `apps_alarm_topic_arn` names a topic, so look at the console until it does):

| Alarm | Means | What to do |
|---|---|---|
| `apps-data-gate-invocations` | 50,000 or more gate calls in an hour (about 8x a generous peak; roughly $0.07 an hour at that rate) | read the gate log for the app name (`x-akmon-app`), remove the app from `data_apps`, or set the gate's concurrency to 0 |
| `apps-data-fetch-invocations` | more than 360 fetcher runs in an hour: the budget (6 a minute) is not holding | set the fetcher's concurrency to 0, read its log (`reason` codes), find which source |
| `apps-data-fetch-throttles` | the fetcher's 3 slots were full, or you set it to 0 | normally a burst: look if it repeats; expected after an emergency stop |
| `apps-data-gate-errors` | 5 or more gate crashes or timeouts in 5 minutes | read the gate log; an app sees `5xx` |

Cost: the whole service is Lambda requests, a few DynamoDB reads and CloudFront requests; the request count is the cost. Look once a day in the first week at: gate `Invocations` (hour), fetcher `Invocations`, the table's read and write units, and Cost Explorer filtered to Lambda, DynamoDB and CloudFront. There is no AWS Budget and no WAF here by design.

## 9. Add a source

One pull request to this repo, adding `platform/data/sources/<id>.json` (and any `lists/` file it uses, and `fixtures/<id>.upstream.json`). CI validates the file (`validateSource`: fixed hosts, anchored params, size and time limits, `redistribute:true`, no key, no redirects). The pull request must carry, as evidence: the terms page URL and what it says about reuse and credit (`licence`, `reviewed.date`, `reviewed.terms_read`), a real recorded answer as the fixture, the call rate against the source's stated limits, and a statement that no key or login is needed. Adding a source changes the cache key (the union of the sources' `params` names, `apps_data.tf`), so the apply shows one in-place change to the cache policy, and the bundles change (CI checks they match). Apps use it only after their own manifest names `data.<id>` and their name is in `data_apps`.

## 10. Undo

In this order; each step is safe to stop after.

1. Remove every app from `data_apps` (step 5 in reverse; or delete the key) and apply. All data calls answer `403 {"error":"data not enabled"}`. Nothing else changes.
2. For an emergency before that, step 7's concurrency 0.
3. To remove the service: in a pull request delete `apps_data.tf`, the `apps-data` origin and the `/_platform/v1/data/*` behavior from `build.tf` (in the same change: the behavior references the policies and the origin the Lambda URL), and the `data_apps` validation if wanted. Apply. Terraform removes the behavior and origin first (an in-place distribution update), then the policies, alarms, URL, Lambdas, roles, log groups and table. If CloudFront refuses to delete a policy still in use, apply once more after the distribution has finished updating. `/_platform/*` is not touched.
4. Destroying the table loses nothing that is not fetched again: it holds only cached upstream answers, locks and counters (each row expires on its own). The registry, the apps' tables and the config are separate.

## Untested

- The whole of it: no AWS credentials existed where it was built. `terraform test` ran with mocked providers (no plan against AWS), so the real plan's resource count, the CloudFront update time, the real IAM evaluation of the policies, and whether the distribution accepts a cache policy with a header and query whitelist plus an origin request policy listing the same header, are unproven.
- That the `ConditionCheckItem` and `UpdateItem` grants are enough for every call in `src/db.mjs` against the real DynamoDB (the local DynamoDB in CI does not enforce IAM). The first fetch that fails with `AccessDeniedException` in the log is the sign.
- `stale-if-error` on a real edge, the real answer times of a cold gate (it should be well under 4 s), and the 5 s gate timeout against a fetcher that is slow.
- The account's real concurrency limit and what happens in the middle of an apply if it is too low (hence step 2).
- Each source's real upstream at deploy time, including a changed format or a block of the Lambda's address range.
- That the alarm thresholds are right for real use (50,000 an hour is a guess at 8x a plausible peak).
