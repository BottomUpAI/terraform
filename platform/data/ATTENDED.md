# Attended steps: live data (the fetcher and the gate)

Nothing here has been run. Each step is for a person at a terminal with the rights it names. Design: small-council `plans/live-data.md`. `<app>` is an app's name (its subdomain, `<app>.build.bitterbridge.net`, and its key in `APPS_CONFIG`); the examples use `aurora-desk`. The service answers `GET /_platform/v1/data/<source>?<params>` on every build host, only for apps whose registry manifest `uses` the source (`data.<id>`) **and** that are switched on: by name in `data_apps`, or, with `data_registry: true` in the config (section 5b), because the builder registered them (the registry is written only by the builds deploy role). `data_deny` turns an app off whatever else says. Until then an app gets `403 {"error":"data not enabled"}`, so applying the infrastructure turns nothing on. Design of the registry switch: small-council `plans/live-data-switch.md`.

Never paste `APPS_CONFIG` into a chat, issue or log: it lists who may play.

## 1. Before the merge: check the account, read the PR's plan

**Merging to `main` applies.** `continuous-delivery.yaml` runs "Terraform apply" on every push to `main`, so there is no second chance after the merge: do these checks on the open pull request.

1. **The account's Lambda concurrency has room.** The three functions reserve 25 (`apps-platform`) + 10 (gate) + 3 (fetcher) = 38. AWS always keeps 100 unreserved, so the account's limit must be at least 138. Read it:

   ```sh
   aws lambda get-account-settings --region us-east-1 \
     --query '{limit: AccountLimit.ConcurrentExecutions, unreserved: AccountLimit.UnreservedConcurrentExecutions}'
   ```

   Proceed only if `limit` is at least 138 (new accounts often start at 10, and some at 1,000). Today `unreserved` should be `limit - 25`; after the apply it is `limit - 38`, and must stay at least 100. If the limit is too low, **do not merge**: the apply would fail on the first reserved concurrency it cannot set, partway through. Ask for an increase (Service Quotas, "Concurrent executions") and wait for it; do not lower the reservations to fit (the test asserts 10 and 3).
2. **The pull request's checks are green** (Continuous Integration: format, `terraform test`, the source-file validation, and "the two committed bundles match the source", `platform/data/dist/gate` and `platform/data/dist/fetcher`). Do this before the merge: merging applies, and a red check means the apply would run code CI rejected.
3. **Read the plan the pull request shows** (its Plan check, or run Actions, "Apply/Plan Changes" on the branch with *apply* off). Expected: **25 to add** (counted as the `resource` blocks in `apps_data.tf`; none uses `count` or `for_each`; the two `archive_file` data sources are not resources in the plan): the table (1), two roles and two policies (4), two log groups (2), two functions (2), the fetcher's async invoke config (1), one function URL and its two permissions (3), the cache, origin request and response headers policies (3), two log metric filters, `DataFetchAttempts` and `DataLockStuck` (2), and seven alarms (7). Plus **two changes in place**:
   - `aws_cloudfront_distribution.build` (a new origin and a new behavior, before `/_platform/*`);
   - `aws_lambda_function.apps_platform`: **expected**. Its zip changes because `platform/dist/handler.mjs` changed; that is what lets the main Lambda accept `data.<id>` manifests. Only its code (hash and version fields) may change.

   Anything else touching the main Lambda, its table or its role, the SSM config, or a role of the builds deploy role: **do not merge**, ask why.
4. **Order against the builder pull request (small-council).** Merge and apply this (platform) pull request **first**. The builder makes apps whose `app.json` uses `data.<id>` and writes the registry manifest; if that reaches the registry before this apply, the OLD main Lambda rejects that app's manifest and every platform call for that app answers `404`. So the builder pull request comes after section 2 below, and no manifest names a source the deployed gate does not know.

## 2. Merge, wait for green, apply

1. Merge the platform pull request (adds `apps_data.tf`, the origin and behavior in `build.tf`, the `data_apps` check in `apps.tf`, `platform/data/`, and the rebuilt `platform/dist/`). The apply starts by itself.
2. The Continuous Integration run on `main` should be green too (it was checked before the merge, section 1, item 2); if it is not, stop and read it.
3. Watch the apply; a distribution update takes some minutes to reach the edge: wait until it says Deployed. (If an apply is ever run by hand, it is the same plan as section 1, item 3.) No app is on yet: `data_apps` is empty.
4. Check nothing else moved: `https://<any app>.build.bitterbridge.net/_platform/v1/me` still answers `401` and a build page still loads.

## 3. Then the builder pull request

Only now merge the small-council builder pull request (see its README for its own order and undo).

## 4. First checks (before any app is listed)

Use any app that exists, here `aurora-desk`. Every answer is plain JSON.

```sh
base=https://aurora-desk.build.bitterbridge.net/_platform/v1/data
curl -s -w '\n%{http_code}\n' "$base/quakes"                  # not listed: 403 {"error":"data not enabled"}
curl -s -w '\n%{http_code}\n' -X POST "$base/quakes"          # 403 from CloudFront (not an allowed method), no body from us
curl -s -w '\n%{http_code}\n' "$base/no-such-source"               # 403 until the app is on (the app check comes before the source check); 404 for a host that is on
curl -s -w '\n%{http_code}\n' https://aurora-desk.build.bitterbridge.net/_platform/v1/me   # 401, unchanged
```

Expected: `403 {"error":"data not enabled"}` for the first and third, `403` (CloudFront's own page) for the POST, `401` for `/me`. A `5xx` or `{"error":"platform unavailable"}` means the gate cannot read `/apps/config` or `/apps/origin-secret`: read the gate's log (`/aws/lambda/apps-data-gate`) before going on. Also look at the alarms (section 8; they tell no one, see there): none of the data alarms should be in alarm; `apps-data-fetch-throttles` and the others sit at "OK" or "Insufficient data". (The audience alarm `apps-audience-stale` treats missing data as breaching, so it stays in ALARM while no app has an audience: expected, and it sends nothing when a topic is added later, because actions fire only on a change of state.)

## 5. Turn on one app

The app's `app.json` `uses` must list the source (`data.<id>`; the builder does this). Then, in the working copy of the config:

```sh
umask 077; cfg="$(mktemp)"
aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
  --query Parameter.Value --output text | jq 'del(.ceilings)' > "$cfg"        # or start from the copy you keep
jq --arg a aurora-desk '.data_apps = ((.data_apps // []) + [$a] | unique)' "$cfg" > "$cfg.new" && mv "$cfg.new" "$cfg"
jq -e '(.data_apps|length) <= 64' "$cfg"                                          # must print true
jq '.apps|has("aurora-desk")' "$cfg"                                              # only for an app that uses auth (see below)
gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg"
gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg"
rm -f "$cfg"
```

A public data-only app (no `auth`, no other platform feature) need not appear in `apps`: the second `jq` may print `false` for it and that is fine. An app that uses `auth` (or any other platform call) does need its `apps.<app>` entry. Then plan and apply as in `platform/ATTENDED.md`, section 1, steps 4 and 5: the plan must show exactly one change, `aws_ssm_parameter.apps_config` in place. The plan refuses a bad `data_apps` (not a list, a repeat, a bad name, more than 64). The config reaches the gate within 60 s of the apply (its cache) and the edge within 5 more minutes.

## 5b. The registry switch: pages the builder registers work at once (the `data-switch` change)

**Merging this change applies.** First, on the pull request (section 1's checks 2 and 3 apply again): the plan must show **0 to add, 0 to destroy, and 4 changes in place**: `aws_lambda_function.apps_platform`, `aws_lambda_function.apps_data_gate` and `aws_lambda_function.apps_data_fetcher`, each only in its code (hash and version fields: the main Lambda and the fetcher carry `config.mjs` and `log.mjs`), and `aws_cloudwatch_metric_alarm.apps_data_gate_invocations`, only its `alarm_description` (it now names `data_deny` and `data_registry`). No new resource, no IAM change, no distribution change, no other alarm change (unless `APPS_ALARM_TOPIC_ARN` is already set, see section 8: then the ten alarms' `alarm_actions` too). Anything else: do not merge. After the apply nothing is on (no new key is in the config yet): run section 4's checks again.

**Do section 8's "Where the alarms tell someone" before the next step.** Then, once:

```sh
umask 077; cfg="$(mktemp)"
aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
  --query Parameter.Value --output text | jq 'del(.ceilings)' > "$cfg"        # or start from the copy you keep
jq '.data_registry = true' "$cfg" > "$cfg.new" && mv "$cfg.new" "$cfg"
jq -e '.data_registry == true' "$cfg"                                          # must print true
gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg"
gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg"
rm -f "$cfg"
```

Plan and apply as in section 5: exactly one change, `aws_ssm_parameter.apps_config` in place; the plan refuses a `data_registry` that is not `true` or `false` and a bad `data_deny`. From then on, every page whose registry manifest names a source works at once, with no edit per page (the builder's own message says so: "Live data checked just after it went live: ... works"). `data_apps` still works beside it.

First, that the switch reached the gate's config (it is read within 60 s of the apply): `aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption --query Parameter.Value --output text | jq -e '.data_registry == true'` prints `true`. Then, with any app whose manifest names `data.quakes` (here `aurora-desk`; none exists before the first data page, so the first line has to wait for it) and a made-up name:

```sh
curl -s -w '\n%{http_code}\n' https://aurora-desk.build.bitterbridge.net/_platform/v1/data/quakes        # 200, once a page that names quakes exists (the first one: infra/builder/RUNBOOK-first-data-page.md) and the caches have lapsed (up to ~6 min)
curl -s -w '\n%{http_code}\n' https://no-such-page-x1.build.bitterbridge.net/_platform/v1/data/quakes     # 403 {"error":"data not enabled"}
curl -s -w '\n%{http_code}\n' https://aurora-desk.build.bitterbridge.net/_platform/v1/data/space-kp      # 403 unless its manifest names space-kp
```

Turn **one page off** (`data_deny` beats `data_apps` and the registry), the whole recipe, each time (a fragment printed to the terminal changes nothing):

```sh
umask 077; cfg="$(mktemp)"
aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
  --query Parameter.Value --output text | jq 'del(.ceilings)' > "$cfg"        # or start from the copy you keep
jq --arg a aurora-desk '.data_deny = ((.data_deny // []) + [$a] | unique)' "$cfg" > "$cfg.new" && mv "$cfg.new" "$cfg"
jq -e --arg a aurora-desk '.data_deny | index($a) != null' "$cfg"             # must print true
gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg"
gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg"
rm -f "$cfg"
```

Then plan (one in-place change, `aws_ssm_parameter.apps_config`) and apply. A page back on: take the name out of `.data_deny` (`jq --arg a aurora-desk '.data_deny -= [$a]'`) and set the secrets again. **Everything off, pages named in `data_apps` stay:** the same recipe with `jq '.data_registry = false'` (check: `jq -e '.data_registry == false'`; or `del(.data_registry)`). Both reach the gate within 60 s of the apply and the edge within 5 more minutes. A `data_registry` that is not a boolean, a `data_deny`/`data_apps` that is not a list of at most 64 distinct valid names, or a mistyped data key turns data **off for every app** (`503 platform unavailable`) when it reaches the Lambda, and leaves login, the store and AI alone. The secret has no pull request, so the guard is the apply's own plan: it **refuses** such a config, the apply fails, SSM keeps the last good value and **the page stays exactly as it was** (and every hourly apply fails until the secret is fixed): after setting a secret, read the apply.

Cost of the switch beyond section 8's: a stranger's made-up host name now makes the gate look the name up in the registry (before, it was refused before any S3 read). Those reads have their own budget (5 a second per container, burst 20, so at most about 50 a second in all, about $0.07 an hour at $0.0004 per 1,000 GETs); the rest of those requests get `429 busy`. A flood of made-up names can therefore make a cold real page answer `429` once; the builder's kit keeps the last good value.

## 6. Checks with curl, one source at a time

For each source in `platform/data/sources/` (read its `params`, and the manifest's `uses`), as the listed app:

```sh
base=https://aurora-desk.build.bitterbridge.net/_platform/v1/data
curl -s -D - "$base/<source>?<param>=<value>"          # 200, JSON {source, ok, stale, fetched_at, age_s, next_check_s, credit, licence, data}
curl -s -D - "$base/<source>?<param>=<value>"          # again at once: the same, `age` or `x-cache` shows Hit from cloudfront
```

The first request after a quiet time can answer `ok:false` (nothing fetched yet) or take up to 4 s while the gate waits for the fetcher; ask again after a few seconds. A `200` carries `cache-control: public, max-age=<= 300>` (lists: `max-age=300`); every `200` and list answer carries `stale-if-error=0`, so the edge never serves an expired object when the origin fails. `ok:false` and stale answers carry `max-age=15`.

Each refusal, with the exact expected status and body (nothing from the request is echoed):

| Request | Expected |
|---|---|
| `GET .../<source>?bogus=1` (a name the source lacks, or a bad value, or a repeated param) | `400 {"error":"bad params"}`. CloudFront drops names no source declares, so a stranger's `?x=1` becomes a plain request: it is answered as if there was no query (a source with required params then says `400`). |
| `GET .../no-such-source` as the listed app | `404 {"error":"unknown source"}` |
| a listed app whose manifest lacks `data.<id>` | `403 {"error":"data not enabled"}` |
| an app not in `data_apps` while `data_registry` is off or absent | `403 {"error":"data not enabled"}` |
| an app in `data_deny` | `403 {"error":"data not enabled"}` (log reason `data_denied`) |
| a malformed `data_registry`, `data_deny` or `data_apps` | `503 {"error":"platform unavailable"}` for every app |
| `data_registry` on, no registry entry, or the registry lookup budget spent | `403 {"error":"data not enabled"}`, or `429 {"error":"busy"}` with `retry-after: 2` when no lookup token was left |
| an app **in** `data_apps` with no registry entry (no manifest in `registry/`) | `403 {"error":"data not enabled"}`, see the check below |
| `POST`, `PUT`, `DELETE` | `403` from CloudFront (the behavior allows GET and HEAD only; the gate's own `405 {"error":"method"}` is only reachable by calling the function URL directly) |
| `apps.<app>.enabled = false` | `410 {"error":"closed"}` |
| `platform_enabled = false` | `503 {"error":"closed"}` |
| the config unreadable | `503 {"error":"platform unavailable"}` |
| over the limiter or Lambda concurrency | `429 {"error":"busy"}` |
| a request that did not come through CloudFront (the function URL, no `X-Origin-Verify`) | refused; do not publish the function URL, and do not try it from a shared machine |

Check the registry-less case once, with a name that is not a real app: add it to `data_apps` (section 5; it needs no `apps.<name>` entry for this check, but the plan accepts the name by its pattern only) and ask `curl -s -w '\n%{http_code}\n' https://<name>.build.bitterbridge.net/_platform/v1/data/quakes`. Expected `403 {"error":"data not enabled"}` (the gate cannot list the registry bucket, so a missing manifest reads as access denied, and the gate treats that as "not found", fail closed, remembered for 60 s). If it answers `503` instead, the gate's S3 adapter is not mapping that case: read the gate log, and remove the name again. A `503` on every request for such an app also costs an S3 read each time. Remove the name afterwards.

Check the list endpoints too (`.../stations`, `.../airports`, `.../gauges`: `{list, title, items}`), and a source the app's manifest does not name: `403`.

Check the table fills and stays small: `aws dynamodb scan --table-name apps-data-cache --select COUNT --region us-east-1` (rows are one per source and distinct parameters, plus short-lived locks and per-minute budget counters).

## 7. The off switches

Nothing is cached longer than 300 s at the edge (every `200` carries `stale-if-error=0`, so the edge never serves a cached answer past its max-age because the origin failed), so each switch is fully in effect within `<= 60 s` (the gate's config cache) `+ <= 300 s` (the edge cache): at most 6 minutes. A `503` for `platform_enabled=false` or an unreadable config is itself cached only briefly, but the `200`s already at the edge stay until their own max-age runs out.

| Switch | How | Effect |
|---|---|---|
| One app | put it in `data_deny` (section 5b) and/or remove it from `data_apps`, plan, apply | that app gets `403 {"error":"data not enabled"}` |
| Every registry page | `data_registry` to `false` (or delete the key), plan, apply | pages not named in `data_apps` get `403`; named ones stay on until `data_apps` is emptied |
| One app, whole platform | `apps.<app>.enabled=false` / `platform_enabled=false`, apply | `410` / `503` for that app (and all its platform calls) / for every app |
| Emergency: stop all upstream fetching now | fetcher reserved concurrency to 0 (below) | no fetch is made; cached answers keep being served until they are stale, then `ok:false`; the throttle alarm rises (on purpose). The fetcher's async invoke config keeps no queue: an invoke the gate sent while it was stopped is dropped after 60 s and never retried, so lifting the stop does not replay old refreshes (requests ask again). |
| Emergency: stop the gate | gate reserved concurrency to 0 (below) | every data call is `5xx`/`429` at once; the platform's other paths are untouched |

**Fastest, with no pipeline (stop-gap, untested):** write the config straight to SSM and, **in the same sitting**, put the same change in both secrets: Terraform applies every hour (`scheduled-terraform-apply.yaml`) and writes the secret's value over the parameter at the next one. Use the compact form (`jq -c`): SSM's 4,096-byte limit is counted on the stored text.

```sh
umask 077; cfg="$(mktemp)"
aws ssm get-parameter --region us-east-1 --name /apps/config --with-decryption \
  --query Parameter.Value --output text | jq -c '.data_registry = false' > "$cfg"     # keeps "ceilings", which is part of the stored value
jq -e '.data_registry == false' "$cfg"                                                # must print true
aws ssm put-parameter --region us-east-1 --name /apps/config --type SecureString --overwrite --value "file://$cfg"
jq 'del(.ceilings)' "$cfg" > "$cfg.s"                                                 # the secret never holds "ceilings"
gh secret set APPS_CONFIG --repo BottomUpAI/terraform < "$cfg.s"
gh secret set APPS_CONFIG --repo BottomUpAI/terraform --app dependabot < "$cfg.s"
rm -f "$cfg" "$cfg.s"
```

(To put one page off instead, use `jq -c --arg a aurora-desk '.data_deny = ((.data_deny // []) + [$a] | unique)'` in the first command and check with `jq -e --arg a aurora-desk '.data_deny | index($a) != null'`.) The gate has it within 60 s and the edge within 5 more minutes. The concurrency command below is faster still for the gate (it answers at once) and needs no config at all.

Emergency stop and restore, console or CLI (no Terraform, no apply):

```sh
aws lambda put-function-concurrency --region us-east-1 --function-name apps-data-fetcher --reserved-concurrent-executions 0
# restore (Terraform's value; the next apply would put it back anyway):
aws lambda put-function-concurrency --region us-east-1 --function-name apps-data-fetcher --reserved-concurrent-executions 3
aws lambda get-function-concurrency --region us-east-1 --function-name apps-data-fetcher    # check: 3
```

For the gate the function name is `apps-data-gate` and the restored value is `10`. The same holds for the gate: while it is at 0, callers get `5xx`/`429` and nothing is queued. Any later Terraform apply (they run every hour, `scheduled-terraform-apply.yaml`) restores both to 3 and 10, so a stop that must outlast the hour needs the switches off in the secret as well: `data_registry` false and `data_apps` emptied (or the page in `data_deny`).

## 8. Reading the alarms, watching the cost

**Every alarm below tells no one until `apps_alarm_topic_arn` is set** (it defaults to empty: the alarms exist and show in the console, and send nothing). Until then the cost alarm cannot wake anyone, and **it is the only brake on public traffic besides the gate's own limits** (per-app and per-source limits, the concurrency of 10 and 3). Set a topic (and confirm its subscription) before the first app goes on, or look at the console daily.

| Alarm | Means | What to do |
|---|---|---|
| `apps-data-gate-invocations` | 50,000 or more gate calls in an hour (about 8x a generous peak; at that rate, about 14 calls a second, Lambda requests cost about $0.01 an hour and the whole gate a few cents an hour; the alarm is early on purpose) | read the gate log for the app name (the `app` field; `via` says whether it is on by name or by the registry), put the app in `data_deny` (and remove it from `data_apps`), or set `data_registry` to false, or set the gate's concurrency to 0 |
| `apps-data-fetch-invocations` (custom metric `AppsData/DataFetchAttempts`) | more than 360 lines in an hour in the fetcher's log with outcome `fetched` or `failed` (filter `?"fetched" ?"failed"`): both spent a token, so this counts upstream attempts; the budget (6 a minute) is not holding. A `refused` outcome (before any token) does not count. | set the fetcher's concurrency to 0, read its log (`source`, `reason`), find which source |
| `apps-data-fetch-calls` (`AWS/Lambda` `Invocations`) | more than 2,400 fetcher invocations in an hour (40 a minute), whatever their outcome: refusals in a loop, a gate asking too often | read both logs; the fetch alarm above can stay quiet while this fires |
| `apps-data-fetch-throttles` | the fetcher's 3 slots were full, or you set it to 0 | normally a burst: look if it repeats; expected after an emergency stop |
| `apps-data-lock-stuck` (custom metric `AppsData/DataLockStuck`, filter `"lock_not_freed"` on the fetcher's log) | 1 or more fetcher locks in 5 minutes that the fetcher could not free (outcome `lock_not_freed`, reason `lock_stuck`). The lock lapses by itself in 10 s, so apps see little; but after the first deploy it means the `FreeLock` IAM condition (`ForAllValues:StringEquals` on `dynamodb:LeadingKeys`) is not working. | see "If `apps-data-lock-stuck` fires" below |
| `apps-data-gate-errors` | 5 or more gate crashes or timeouts in 5 minutes (Lambda `Errors`) | read the gate log; an app sees `5xx` |
| `apps-data-gate-5xx` (`AWS/Lambda` `Url5xxCount`, dimension `FunctionName`) | 5 or more `5xx` returned by the gate's function URL in 5 minutes, including its own `503 platform unavailable` (config or secret unreadable), which `Errors` does not see. It also fires on a deliberate `platform_enabled=false` (the gate answers `503 closed`, a 5xx), so expect it after that switch | read the gate log for `data_unavailable`; after a deliberate `platform_enabled=false` it is expected |

### Where the alarms tell someone

The variable `apps_alarm_topic_arn` (default empty: no alarm tells anyone; the audience alarms in `apps.tf` use it too) is now fed from the repository **Actions variable** `APPS_ALARM_TOPIC_ARN` (`terraform-apply.yaml` passes it as `TF_VAR_apps_alarm_topic_arn`; the plan refuses anything that is not empty or an SNS topic ARN in `us-east-1`). Set it once, before `data_registry` goes on:

```sh
region=us-east-1
arn="$(aws sns create-topic --region "$region" --name apps-alarms --query TopicArn --output text)"
aws sns subscribe --region "$region" --topic-arn "$arn" --protocol email --notification-endpoint '<ADDRESS>'   # an address read on a phone
# open the confirmation mail and confirm it, then:
aws sns list-subscriptions-by-topic --region "$region" --topic-arn "$arn" --query 'Subscriptions[].SubscriptionArn'   # a real ARN, not PendingConfirmation
gh variable set APPS_ALARM_TOPIC_ARN --repo BottomUpAI/terraform --body "$arn"
```

`<ADDRESS>` is for Nathan to choose (it is not in this repo). Run an apply (the plan: ten `aws_cloudwatch_metric_alarm` resources with `alarm_actions` changed in place, three audience and seven data, and nothing else). Then test the whole path once: `aws cloudwatch set-alarm-state --region us-east-1 --alarm-name apps-data-gate-errors --state-value ALARM --state-reason "test"`: the mail must arrive (the alarm goes back to `OK` by itself at its next evaluation). Under the topic's default policy, alarms in this account may publish to it; if no mail arrives, read the topic's access policy and the alarm's history ("Failed to execute action"). Email costs nothing at this volume (the first 1,000 a month are free). A Dependabot-run plan has no Actions variables and shows the actions as removed; it is not applied.

Cost: the whole service is Lambda requests, a few DynamoDB reads and CloudFront requests; the request count is the cost. Look once a day in the first week at: gate `Invocations` (hour), fetcher `Invocations`, the table's read and write units, and Cost Explorer filtered to Lambda, DynamoDB and CloudFront. There is no AWS Budget and no WAF here by design. Worst case, honestly: **the gate's limiter does not cap what we pay.** It runs inside the gate, so a call it refuses is still a billed, logged Lambda call, and CloudFront in front has no cap (a request for **any** host name under the build domain reaches the gate: that was so before the registry switch too). What caps the gate is its concurrency, 10, over the time a call takes: a refusal takes about 1 to 3 ms, so up to a few thousand calls a second. Estimate from list prices (Lambda $0.20 per million requests, $0.0000166667 per GB-second; Logs ingestion $0.50 per GB, about 0.5 KB a call with Lambda's own lines; DynamoDB $0.125 per million read units; CloudFront $0.01 per 10,000 requests and $0.085 per GB): requests $2 to $7 an hour, duration about $0.08 an hour (10 × 0.125 GB × 3,600 s), logs $3 to $9 an hour, so **about $5 to $16 an hour in the gate sustained ($120 to $390 a day)**, plus CloudFront (about $3.3 an hour at 400 calls a second: $1.44 requests, $1.84 transfer for 15 KB answers). At the limiter's own 400 calls a second the gate costs about $0.5 to $1.1 an hour plus logs $0.4 an hour. **The brake is the alarm, not a limit:** `apps-data-gate-invocations` fires within the hour at 14 calls a second sustained, and the stop is one command (section 7). Set a topic first. Possible cheaper logging (a proposal, not done: it would change the gate's function): `logging_config { log_format = "JSON", system_log_level = "WARN" }` drops Lambda's START/END/REPORT lines. This is an estimate from list prices, not a measurement.

**If `apps-data-lock-stuck` fires after the first deploy:** the fetcher's `DeleteItem` on its lock row was refused or failed. Look at `/aws/lambda/apps-data-fetcher` for the `lock_not_freed` line (`source`), and at the same invocation's other lines; the error text itself is never logged, so find it with the Lambda role's CloudTrail event (`DeleteItem` on `apps-data-cache`, `errorCode` `AccessDenied`, the IAM message names the failing condition key) or by running a fetch and reading `aws dynamodb get-item` on `pk=data#lock`. If it is `AccessDenied`, the `dynamodb:LeadingKeys` condition on the fetcher's `FreeLock` statement does not match the lock partition key (check the exact `pk` value the code writes, `lockPk` in `platform/data/src/cachedb.mjs`, against the statement in `apps_data.tf`). Until it is fixed the cost is that a fetch's lock holds for 10 s: the gate ignores a fetcher lock older than 4 s when deciding whether a fetch is in flight, so losers do not wait on it.

## 9. Add a source

One pull request to this repo, adding `platform/data/sources/<id>.json` (and any `lists/` file it uses, and `fixtures/<id>.upstream.json`). CI validates the file (`validateSource`: fixed hosts, anchored params, size and time limits, `redistribute:true`, no key, no redirects). The pull request must carry, as evidence: the terms page URL and what it says about reuse and credit (`licence`, `reviewed.date`, `reviewed.terms_read`), a real recorded answer as the fixture, the call rate against the source's stated limits, and a statement that no key or login is needed. Adding a source changes the cache key (the union of the sources' `params` names, `apps_data.tf`), so the apply shows one in-place change to the cache policy, and the bundles change (CI checks they match). Apps use it only after their own manifest names `data.<id>` and their name is in `data_apps`.

## 10. Undo

In this order; each step is safe to stop after.

1. Set `data_registry` to `false` (or delete it) **and** remove every app from `data_apps` (section 5 in reverse; or delete the key), then apply. All data calls answer `403 {"error":"data not enabled"}`. Nothing else changes.
2. For an emergency before that, section 7's concurrency 0.
3. To remove the service: in a pull request delete `apps_data.tf` **and its `run` blocks from `tests/root.tftest.hcl`** (the `apps_data_*` runs reference its resources; leaving them fails `terraform test` and so the pull request), the `apps-data` origin and the `/_platform/v1/data/*` behavior from `build.tf` (in the same revert: the behavior references the policies and the origin the Lambda URL), and the `data_apps` validation if wanted. Apply. Terraform removes the behavior and origin first (an in-place distribution update), then the policies, alarms, URL, Lambdas, roles, log groups and table. If CloudFront refuses to delete a policy still in use, apply once more after the distribution has finished updating. `/_platform/*` is not touched.
4. Destroying the table loses nothing that is not fetched again: it holds only cached upstream answers, locks and counters (each row expires on its own). The registry, the apps' tables and the config are separate.

## Rulings and known limits

Each is a decision taken on purpose, with its cost if it was the wrong one.

- Ruling (registry switch): `data_registry` absent means off, and new keys (`data_registry`, `data_deny`) rather than a changed `data_apps`. Why: merging must turn nothing on while no alarm tells anyone, and `data_apps` must keep its meaning. Cost if wrong: one attended edit to turn it on; two lists to read.
- **Trust boundary (registry switch):** with `data_registry` on, **write access to `BottomUpAI/builds` main is what switches an app's data on** (the deploy role copies each build's `app.json` to `registry/<name>.json` and trusts any push to that branch). Before, switching on also needed the `APPS_CONFIG` secret. The reach is bounded: only reviewed public sources, only for the name pushed, under the global limits, off with `data_deny`; and a manifest that does not validate is refused by the gate. Who has write access there is not in this repo (the organization's settings); the builder's deploy key is one. **Proposed, not done:** a branch ruleset on `builds` main that blocks direct pushes except for the builder's deploy key, and review for `.github/workflows` there. Cost if wrong: someone with write access to `builds` can put a page on live data (cents an hour at the limits) without the secret.
- Ruling (registry switch): an `apps_alarm_topic_arn` may name a topic in any account (the variable is checked for shape and region only; pinning the account would need the validation to read the caller's identity). Why: whoever can set an Actions variable can already change the workflow. Cost if wrong: alarm text (an alarm's name and state) goes to another account's topic, or the alarms are silenced.
- Ruling (registry switch): a missing registry name is remembered 60 s for an app named in `data_apps` and only 15 s with the switch, and a name in `data_apps` spends no lookup token. Why: the builder checks a page just after it is live and the registry copy may land a few seconds after the site; a flood of made-up names should not starve the pages named in `data_apps`. Cost if wrong: strangers' names are looked up four times as often (still inside the budget), and above about 6 made-up names a second per container a cold registry-only page sees 1 to 8 % of its requests answered `429` right after its manifest lapses (simulated by the reviewer; the builder's kit keeps the last good value).
- Ruling (registry switch): a mistyped data key (`data_denny`, `Data_registry`, `dataDeny`, `data.deny`, a key with a leading blank or a look-alike character: any top-level key with `data`, `deny` or `registry` anywhere in it, in any case, other than the three) is refused by the plan and, if it reaches the config some other way, turns data off for every app. Why: a typo in the off switch must not leave a page on, nor a typo in an on switch half-on. Cost if wrong: one typo takes data off everywhere until fixed.
- Known limit (registry switch): the gate cannot tell a registry entry that is missing from a read it is not allowed to make (without `s3:ListBucket`, S3 answers 403 for both), and with `data_registry` on it logs no `registry_missing` line for a registry-only name. So if the gate role ever loses `s3:GetObject` on `registry/*`, every registry-only page answers `403 data not enabled` and nothing says why. Sign: pages the builder just published and the builder's own check say "NOT switched on" while `/apps/config` has `data_registry: true` and the page's registry entry exists (`aws s3api head-object` from an attended session); a `data_apps` name still logs `registry_missing`. Cost if wrong: pages stay dark until the grant is restored; nothing is exposed.
- Ruling (registry switch): a malformed data key turns data off for every app, listed ones too, and deny beats allow. Why: a list that cannot be read cannot be trusted; the deny list is the emergency switch. Cost if wrong: one typo takes data off everywhere until fixed (the plan refuses most typos first).
- Ruling (registry switch): registry reads that miss the 60 s cache spend a per-container budget (5 a second, burst 20) and concurrent reads of one name share one read; the missing-name memory holds at most 512 names. Why: with the switch on a stranger's host name costs an S3 read; this bounds that to about $0.07 an hour. Cost if wrong: a cold real page can see one `429` during a flood of made-up names.

- Ruling: a separate cache table (`apps-data-cache`), not rows in `apps-platform`. Why: a data bug or a flood cannot touch players' state, and the table can be dropped alone. Cost if wrong: one more table and IAM statement to keep; nothing to migrate.
- Ruling: "member" = the app's manifest uses `auth` OR a row was read by one within the last hour (`member_at`). Why: the data request carries no session, so membership can only be inferred per app. Cost if wrong: a stranger opening a member app's host gets member priority in the fetch budget, and a public-app caller cannot remove a reserve a member read gave the row.
- Ruling: edge cache at most 300 s, and every `200` carries `stale-if-error=0`. Why: CloudFront would otherwise serve an expired object on an origin 5xx, which would mask a `503 closed` or an unreadable config. Cost if wrong: during a real outage apps see the error at once instead of old data (the gate itself serves stale rows for `max_stale`).
- Ruling: the plan's "the edge serves what it has on 429" cannot happen: CloudFront passes 4xx through. Cost: a `429 busy` reaches the app; apps must keep their last good value (the builder's `data.js` does).
- Ruling: quakes `min` has no `all` and no `1.0`: the week feeds are 1.0 to 1.3 MB decompressed, over the 1 MiB cap. Cost if wrong: an app cannot ask for the full week; raising the cap needs a reviewed change to the limit.
- Ruling: unknown query names are dropped at the edge (answered `200` as if absent, not `400`) because the cache policy's whitelist forwards only the names some source declares. Cost: a typo in a name is silent; a required param then says `400`.
- Ruling: the edge key is the raw query. `?a=1&b=2` and `?b=2&a=1`, or a default spelled out, are distinct edge entries for one row: bounded (the names and values are validated, `%` and `+` are refused), not closed. Cost: some extra gate calls, never extra upstream fetches (the row is shared).
- Ruling: the per-source budget of 2 fetches a minute keeps about 12 `tides-now` harbours (ttl 360 s) and about 10 `weather-now` airports (ttl 300 s) fresh; the others serve stale with a true `age_s` and `stale:true`. Why: one flooded source cannot spend the whole upstream allowance. Cost: popular stations stay fresh, rare ones lag; raising the cap needs a look at the upstream's stated rate.
- Ruling: a two-part source (two GETs) spends one token for both. Cost: its true upstream rate is up to twice the token rate; sources must stay well inside their stated limits at that rate.
- Ruling: the CO-OPS `application` query parameter is `akmon-platform` with no `/1` (a slash would need encoding in the query); the other sources send `akmon-platform/1` as the user agent. Cost: an upstream that wants a version in it could refuse; none documented so.
- Ruling: `river-now` uses the new USGS Water Data API (`api.waterdata.usgs.gov`), keyless, with a rate limit per IP per hour that USGS does not publish (a key only raises it): a known limit, the one fetch per gauge per 15 minutes and the shared budget keep us far under any plausible figure, but it is not measured. The content type was `application/json; charset=utf-8` on one real GET on 2026-12-24. Cost if wrong: if USGS limits the Lambda's address range, `river-now` answers `ok:false` or stale until the limit lifts. Each reading has its own time: `flow_t` and `stage_t`; `t` is only the first feature's time and apps must prefer `flow_t` and `stage_t`, since a discontinued series can sit years behind a current one.
- Ruling: `river-now` asks for `limit=10` (the API's default for this collection, stated in its OpenAPI document; the maximum is 50000), and its identity check is the upstream filter only. The documented API honours `monitoring_location_id` and a comma list in `parameter_code` (both "split parameters"), and one real GET for gauge 11162500 returned two features, both with `monitoring_location_id` `USGS-11162500`, content type `application/json; charset=utf-8` (the fetcher compares the part before `;`, so `accept` `application/json` matches). The pick language cannot compare a feature's site with the request's `site` param, and a fetcher-level `expect` rule was not built (not small). So nothing checks that an answer is for the gauge asked: if the upstream ignored the filter, features of other sites could be stored. The pick does take flow and stage through `find` on `parameter_code`, which with `limit=10` bounds the damage to ten features and the first match. Cost if wrong: a wrong gauge's reading shown under the right name.
- Ruling: a non-empty raw query must be `name=value` segments joined by single `&` (name non-empty without `=` or `&`, value non-empty without `&`); `&&`, a leading or trailing `&`, `x`, `=v` and `a=` are `400 bad params`. Why: each spelling is a separate edge key for one row. Cost: an app that sends an empty value must omit the name.
- Ruling: the gate's IAM spans the whole cache table (`PutItem`/`UpdateItem`, not only lock and budget rows) and it reads the full `/apps/config` (every app's settings), not only `data_apps`. Why: a leading-key or attribute condition cannot be tested here and a mistake would break the gate. Cost: a gate compromise can write any cache row and read all app settings.

Also accepted:

- **A hanging optional part costs every refresh the full 3 s.** A source's optional part (such as the second `space-wind` GET) that hangs makes every refresh of that source wait to the 3 s deadline before it serves the required part, and nothing backs that part off: the next refresh tries it again and waits again. The answer is still correct (the optional fields are null); it is slower, and the fetch slot is held longer.
- **A required field turns an upstream null into a failed fetch.** If the upstream sends null for a required field (`kp_now` in `space-kp`, `level_m` in `tides-now`), the fetch fails with a back-off, and the old value stays served with its true age (then `stale:true`) until the upstream sends a number or `max_stale` runs out. Apps see an old reading, not a null.
- **The per-source budget is shared by all variants.** A stranger cycling variants can keep a popular row from refreshing until its `max_stale` runs out. No per-variant fairness rule exists.
- **No per-IP limit.** The limiter is keyed by app; the viewer address is not forwarded to the gate.

## Untested

- The whole of it: no AWS credentials existed where it was built. `terraform test` ran with mocked providers (no plan against AWS), so the real plan's resource count (25 is counted from the source, not from a plan), the CloudFront update time, and whether the distribution accepts a cache policy with a header and query whitelist plus an origin request policy listing the same header (a header in both is the documented, harmless case), are unproven.
- That the IAM policies evaluate as intended: in particular that `ForAllValues:StringEquals` on `dynamodb:LeadingKeys` allows the lock `DeleteItem` (the `apps-data-lock-stuck` alarm, or a `lock_not_freed` line with reason `lock_stuck` in the fetcher's log, is the sign) and denies a delete of any other row. The local DynamoDB in CI does not enforce IAM.
- That the `ConditionCheckItem` and `UpdateItem` grants are enough for every call in `src/db.mjs` against the real DynamoDB. The first fetch that fails with `AccessDeniedException` in the log is the sign.
- That the `?"fetched" ?"failed"` log metric filter matches the real Lambda log lines (OR-term syntax per the CloudWatch filter docs, never run against CloudWatch; also that the word `failed` does not match unrelated lines, such as a stray `failed` on a `refused` line, which would over-count; the stuck-lock line now uses reason `lock_stuck` so it cannot), so `AppsData/DataFetchAttempts` may stay empty or high; the alarm treats missing data as fine, so it would then never fire. Check once that the metric appears after the first fetch.
- The async invoke config's real behaviour with the emergency stop (events dropped after 60 s, no retry), and that Lambda accepts it together with reserved concurrency 0.
- The real answer times of a cold gate (it should be well under 4 s), and the 5 s gate timeout against a fetcher that is slow. Whether CloudFront honours `stale-if-error=0` as documented (the error is shown, not an expired object) is unproven.
- The registry-less check above on a real bucket: whether S3 answers `AccessDenied` rather than `NoSuchKey` for a missing key depends on the gate role having no `s3:ListBucket`, as intended.
- The account's real concurrency limit and what happens in the middle of an apply if it is too low (hence section 1).
- Each source's real upstream at deploy time, including a changed format or a block of the Lambda's address range.
- That `Url5xxCount` is published for this function URL with the `FunctionName` dimension as the AWS docs say, and that CloudFront's own 5xx are not confused with it.
- The registry switch on real AWS: that `data_registry` reaches the gate through SSM unchanged, how CloudFront treats the gate's refusals: per its documentation ("HTTP status codes that CloudFront caches") a `403` is cached only when the origin sends `max-age` or `s-maxage` (the gate sends `no-store`) and a `429` is not cached; a `404` or `503` is cached for the error-caching minimum (10 s by default) unless `no-store` stops it, which is unproven, and that the lookup budget (5 a second per container) is enough for the first minutes of a new page on a cold container.
- The builder's check after a page is live (small-council `infra/builder`, `data_probe`): never run against the real host; its ten-second wait and retries are a guess at how soon the registry copy lands.
- `apps_alarm_topic_arn`: that a CloudWatch alarm publishes to a topic made by `aws sns create-topic` under its default policy, and that Dependabot runs see no Actions variables.
- That the alarm thresholds are right for real use (50,000 an hour is a guess at 8x a plausible peak; 2,400 an hour is a guess at ten times the fetch ceiling).
