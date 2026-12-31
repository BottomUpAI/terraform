# terraform

Infrastructure for [bottomuplabs.ai](https://bottomuplabs.ai) and the `BottomUpAI` GitHub organization.

## What it manages

- GitHub org plumbing via `bitterbridge/terraform-modules` (`repositories`, `organization_basic`): the state bucket, the GitHub OIDC role, and per-repo Actions variables.
- The `bottomuplabs.ai` Route 53 hosted zone. It was created by the registrar and is **imported**, never recreated; `prevent_destroy` guards it.
- `modules/static_site`: a private S3 bucket behind CloudFront (OAC), with an ACM certificate, a viewer-request function (directory index rewrite, and www → domain unless `redirect_www = false`), security headers, real 404s, and access logs. Used four times: `bottomuplabs.ai` (with www), and `blog.`, `wiki.` and `notebooks.bottomuplabs.ai` (without). An optional input, `extra_origins` (empty by default, so nothing changes without it), adds custom origins and path behaviors for a site that must route a few paths to an application; it never attaches the site's function or response-headers policy to them, and the distribution's 403/404 error pages still apply to them. See `modules/static_site/README.md`.
- One deploy role per site, each trusted only by a `main` branch, by exact match, and limited to that site's bucket and distribution, with the bucket, distribution id and role ARN set as Actions variables in that repo:

  | Site | Role | Assumed by | Variables |
  |------|------|------------|-----------|
  | `bottomuplabs.ai` | `BottomUpAI-site-deploy` | `BottomUpAI/site` | `SITE_*` |
  | `blog.bottomuplabs.ai` | `BottomUpAI-blog-deploy` | `BottomUpAI/site` | `BLOG_*` |
  | `wiki.bottomuplabs.ai` | `BottomUpAI-wiki-deploy` | `BottomUpAI/site` | `WIKI_*` |
  | `notebooks.bottomuplabs.ai` | `BottomUpAI-notebooks-deploy` | `BottomUpAI/notebooks` and `BottomUpAI/site` | `NOTEBOOKS_*` |
- PR previews for `BottomUpAI/site` (`preview.tf`): one private bucket, one distribution with a `*.preview.bottomuplabs.ai` certificate and wildcard record, and a viewer-request function that maps `pr-<N>[-blog|-wiki|-notebooks].preview.bottomuplabs.ai` to the prefix `pr-<N>/<site>/`. Every response carries `X-Robots-Tag: noindex, nofollow`; objects expire after 30 days. The role `BottomUpAI-site-preview` is trusted only for the site repo's `pull_request` runs and can write only `pr-*` there (variables `PREVIEW_*`).
- Build bot sites (`build.tf`): the preview pattern for `<name>.build.bitterbridge.net` (agent-made work stays off bottomuplabs.ai, Nathan's own voice), mapped to the prefix `<name>/` in the private bucket `build.bitterbridge.net`; records in the registrar-made `bitterbridge.net` zone, read as data. Noindex, and a CSP that stops form posts. The role `BottomUpAI-builds-deploy` is trusted only for `BottomUpAI/builds` main and can write only that bucket (variables `BUILD_*` there). Design: small-council `plans/build-bot.md`.
- Build bot apps (`apps.tf`, `platform/`): the Akmon app platform, one Lambda (`apps-platform`) behind the build distribution at `/_platform/*` on every `<name>.build.bitterbridge.net`. CloudFront reaches it through a function URL with a secret `X-Origin-Verify` header; a viewer-request function (`build/platform_request.js`) sets `x-akmon-app` from the host. Never cached, `default-src 'none'`, and only the headers and the two cookies it needs (`__Host-akmon_session`, and the short-lived `__Host-akmon_login` that ties a login's callback to the browser that started it) are forwarded. Data is one DynamoDB table (`apps-platform`, items expire by `expires_at`) and the private bucket `apps.build.bitterbridge.net` (`registry/<name>.json`, written by `BottomUpAI-builds-deploy` via `APPS_BUCKET`; `media/`, kept as long as their game is up: nothing in the bucket or the table expires a picture, see `platform/README.md`, "Keeping pictures"). Secrets and config live in SSM under `/apps/`, readable only by the platform role. The per-app config is the sensitive variable `apps_config`, fed from the Actions secret `APPS_CONFIG` (no default: a plan without it fails); the money ceilings ($50/month, $45/app/month, $5/player/day) are public constants in `apps.tf`. Every build now gets one strict CSP (`default-src 'self'`, no inline scripts, `connect-src 'self'`). The Lambda ships the committed bundle `platform/dist/`; see `platform/README.md`. The OpenAI key (`/apps/openai-api-key`) is never managed by Terraform, so it never reaches state; it is put by hand (`platform/README.md`).
- Live data for apps (`apps_data.tf`, `platform/data/`): `GET /_platform/v1/data/<source>` on every build host, answered from a cache table (`apps-data-cache`) by a small gate Lambda, with one fetcher Lambda as the only caller of the reviewed upstream sources (`platform/data/sources/*.json`). Off for every app until its name is in `data_apps` in `APPS_CONFIG`, or until `data_registry: true` is set (then any app whose registry manifest names a source is on; `data_deny` turns one off). Cached at the edge for at most 5 minutes (`stale-if-error=0`); the fetcher has a reserved concurrency of 3 and a one-command emergency stop. The alarms tell no one until `apps_alarm_topic_arn` is set, and the cost alarm is the only brake on public traffic besides the gate's own limits. The attended steps (merging applies: check the account's concurrency and read the PR's plan first; merge this before the small-council builder PR), checks, off switches, undo, the rulings and known limits, and what is untested are in `platform/data/ATTENDED.md`.
- `APPS_CONFIG` must also exist as a **Dependabot** secret, with the same value as the Actions secret. Dependabot runs can't read Actions secrets, and without it every Dependabot PR's Plan fails (the variable has no default) and auto-merge stalls.
- The live-feed writer (`live_feed_writer.tf`): the IAM user `live-feed-writer` with one inline policy, `s3:PutObject` on `live/v1/*` in the apex bucket and nothing else. It is how jobs publish the small JSON snapshots the home page reads. No access key is in Terraform (it would sit in state); the key is minted by hand after apply.
- Fastmail mail records and the GitHub Pages subdomain (`resume.`).

## Tests

```sh
npm test          # CloudFront function (node:test)
npm test --prefix platform   # the app platform (after npm ci --prefix platform)
terraform test    # module/root plan assertions with mock providers
```

`scripts/verify-live.sh` checks the live site and DNS (redirects, 404s, security headers, geo restriction, nameservers, mail records). CI runs it after every apply and hourly.

## Bootstrap (one time)

1. Apply with local state, which creates the state bucket `bottomupai.terraform` and the OIDC role.
2. Add the `backend "s3"` block and run `terraform init -migrate-state`.
3. From then on, CI plans on pull requests and applies on `main`.
