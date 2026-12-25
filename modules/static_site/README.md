# modules/static_site

A private S3 bucket behind one CloudFront distribution (OAC), with an ACM certificate, a viewer-request function, a response-headers policy, real 404s and access logs. Used for `bottomuplabs.ai` (`module.site`, with www) and `blog.`, `wiki.`, `notebooks.` (no www).

## `extra_origins` (optional, empty by default)

Adds custom origins and path behaviors to the distribution, for a site that must send a few paths to an application (the atproto PDS at `bottomuplabs.ai`). Left at its default `{}` the module generates no extra block: the plan for every site is unchanged (`tests/static_site.tftest.hcl` asserts one S3 origin and no ordered behavior; before and after plans were also compared on the mocked provider, see the PR).

```hcl
extra_origins = {
  origins = {
    pds-origin = { domain_name = "pds-origin.bottomuplabs.ai", read_timeout = 60 }
  }
  behaviors = [ # evaluated in this order; the first matching pattern wins; the default behavior is last and stays the site's
    for p in ["/xrpc/*", "/.well-known/oauth-*", "/oauth/*", "/@atproto/*"] : {
      path_pattern             = p
      origin                   = "pds-origin"
      cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # managed CachingDisabled
      origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # managed AllViewerExceptHostHeader
      allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    }
  ]
}
```

Rules, all checked by variable validation (and `terraform test`):

- An origin's `domain_name` is a lowercase DNS name (two labels or more) and never the site's own `domain_name` or its www form (a loop). Its id is lowercase letters, digits and hyphens, and not `site-s3`.
- Every origin is custom, `https-only`, TLS 1.2. There is no attribute to change that.
- Every behavior names a declared origin; every origin is used by some behavior (an unused one is a typo).
- `path_pattern` starts with `/`, uses only CloudFront's path characters, has a first path segment that does not start with a wildcard (so not `/*`, `/**`, `/*.json`, `/*/x` or `*`: each would catch the site's own paths, and CloudFront reads a pattern with or without its leading slash the same; the default behavior is the site's), and is unique. `/xrpc/*` and `/.well-known/oauth-*` are fine: a literal first segment, a wildcard later.
- `allowed_methods` is one of the three sets CloudFront accepts; `viewer_protocol_policy` is `redirect-to-https` or `https-only`; policy ids are UUIDs. `cache_policy_id` has no default, so nothing is cached by accident.

**No viewer function and no response-headers policy on an extra behavior, on purpose.** The viewer-request function rewrites directory URLs and redirects www; the response-headers policy sets the site's CSP (`default-src 'self'` and so on), frame DENY and HSTS. Neither belongs on an application's own pages: the CSP and `X-Frame-Options: DENY` would break an OAuth sign-in page. The module has no attribute that attaches them. Terraform silently drops attributes an object type does not declare, so a caller who passes `response_headers_policy_id` or `function_association` gets nothing, not an error; a test asserts that nothing arrives.

**Distribution-wide settings still reach extra origins.** The distribution's `custom_error_response` maps a 403 and a 404 from any origin to `/404.html` with status 404 (cached 60 s). So a 404 from an extra origin becomes the site's 404 page and a 403 becomes a 404; its own error body is lost for those two statuses. 400, 401 and 5xx pass through. Nothing here can scope that to one behavior. Likewise `default_root_object`, the certificate, geo restriction, price class, logging and any web ACL are the distribution's. Logging: the standard access log covers extra behaviors too.

Order of operations (the PDS case): the origin must resolve and answer before the caller sets the input; set it in its own PR, read the plan (one origin and four behaviors added, nothing else changing), apply, check. Undo: set the input back to `{}` (or remove the line) and apply.

Quota: CloudFront allows 75 cache behaviors per distribution by default (CloudFront quotas page, read 2026-12-23); the site has none of its own.

### Check the distribution's pricing plan first (read-only)

CloudFront has flat-rate pricing plans (Free $0, Pro $15, Business $200, Premium from $1,000 per month, one distribution per plan; announced November 2025). From the documentation read on 2026-12-23 (<https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html>, <https://docs.aws.amazon.com/PricingPlanManager/latest/UserGuide/plans.html>):

- Custom origins, ordered behaviors and WebSockets are not on the list of unsupported features; WebSockets are listed as included in every tier. No cap on the number of behaviors or origins is stated on those pages (a third-party article claimed 10 on Pro; not in AWS's pages, check the console if the distribution is on a plan).
- Each tier has monthly allowances: Free 1M requests and 100 GB, Pro 10M and 50 TB, Business 125M and 50 TB. The PDS adds request volume (XRPC calls, relay sync).
- A plan requires an AWS WAF web ACL on the distribution; WAF body inspection covers only 16 KB (Free, Pro) or 64 KB (Business, Premium), which matters for blob uploads through `/xrpc/*`. Rule counts are 5, 25, 50, 75.
- This module sets no `web_acl_id`, so a distribution on a plan would show that as drift in `terraform plan`.

Before enabling `extra_origins` on the apex, the attended session should run, with credentials, all read-only:

```sh
# 1. Which plan (if any) covers the apex distribution? The command exists (AWS CLI reference, read 2026-12-25); each summary has
#    resourceArns (the covered distributions), planTier, status. Add --region us-east-1 if it says no endpoint (region not confirmed).
aws pricing-plan-manager list-subscriptions --query 'subscriptionSummaries[].{arn:arn,tier:planTier,status:status,covers:resourceArns}'
# 2. What the distribution is today (web ACL, behavior and origin counts, quota headroom):
aws cloudfront get-distribution --id <APEX_DISTRIBUTION_ID> \
  --query 'Distribution.{Status:Status,WebACL:DistributionConfig.WebACLId,Origins:DistributionConfig.Origins.Quantity,Behaviors:DistributionConfig.CacheBehaviors.Quantity,Aliases:DistributionConfig.Aliases.Items}'
```

A `WebACL` that is not empty, or a subscription for that ARN, means the apex is on a plan: then read the request allowance against the expected PDS traffic and the WAF rules against XRPC bodies before applying. Empty and no subscription: pay-as-you-go, nothing above applies.
