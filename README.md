# terraform

Infrastructure for [bottomuplabs.ai](https://bottomuplabs.ai) and the `BottomUpAI` GitHub organization.

## What it manages

- GitHub org plumbing via `bitterbridge/terraform-modules` (`repositories`, `organization_basic`): the state bucket, the GitHub OIDC role, and per-repo Actions variables.
- The `bottomuplabs.ai` Route 53 hosted zone. It was created by the registrar and is **imported**, never recreated; `prevent_destroy` guards it.
- `modules/static_site`: a private S3 bucket behind CloudFront (OAC), with an ACM certificate, a viewer-request function (directory index rewrite, and www → domain unless `redirect_www = false`), security headers, real 404s, and access logs. Used three times: `bottomuplabs.ai` (with www), `blog.bottomuplabs.ai` and `notebooks.bottomuplabs.ai` (without).
- One deploy role per site, each trusted by a single repo's `main` and limited to that site's bucket and distribution, with the bucket, distribution id and role ARN set as Actions variables in that repo:

  | Site | Role | Assumed by | Variables |
  |------|------|------------|-----------|
  | `bottomuplabs.ai` | `BottomUpAI-site-deploy` | `BottomUpAI/site` | `SITE_*` |
  | `blog.bottomuplabs.ai` | `BottomUpAI-blog-deploy` | `BottomUpAI/site` | `BLOG_*` |
  | `notebooks.bottomuplabs.ai` | `BottomUpAI-notebooks-deploy` | `BottomUpAI/notebooks` | `NOTEBOOKS_*` |
- Fastmail mail records and the GitHub Pages subdomain (`resume.`).

## Tests

```sh
npm test          # CloudFront function (node:test)
terraform test    # module/root plan assertions with mock providers
```

`scripts/verify-live.sh` checks the live site and DNS (redirects, 404s, security headers, geo restriction, nameservers, mail records). CI runs it after every apply and hourly.

## Bootstrap (one time)

1. Apply with local state, which creates the state bucket `bottomupai.terraform` and the OIDC role.
2. Add the `backend "s3"` block and run `terraform init -migrate-state`.
3. From then on, CI plans on pull requests and applies on `main`.
