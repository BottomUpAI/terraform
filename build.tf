# Sites made by the build bot (Nathan's call, Dec 20: "Yes to Akmon").
#
# Served under a domain for agent-made work, not bottomuplabs.ai: that site is
# Nathan's own voice (his call, Dec 20), so machine-built pages stay off it.
# The zone (bitterbridge.net) was created by the registrar in this account and
# is read here, not managed. Change build_zone/build_domain to move builds.
#
# Nathan DMs akmon a request; a builder at home makes a static site with
# Claude Code and pushes it to BottomUpAI/builds, one folder per build. That
# repo's workflow copies <name>/site/ to this bucket under <name>/, and a
# viewer-request function serves it at <name>.build.bitterbridge.net
# (build/viewer_request.js). The preview pattern (preview.tf) again: one
# private bucket, one distribution with a wildcard certificate, one wildcard
# record. Design: small-council plans/build-bot.md.
#
# Every response says noindex: a build is public to anyone with its link but
# not indexed. Every build gets one strict CSP (a headers policy is per
# behavior, not per host): everything from the build's own origin, no inline
# scripts, no fetches or form posts elsewhere, no framing, plugins or <base>
# tricks. Inline styles stay allowed for generated markup; with images locked
# to the origin they leak nothing. The builder refuses inline scripts and
# off-site scripts and stylesheets, so a build can't ship broken under it.
#
# /_platform/* on every build host goes to the app platform (apps.tf): never
# cached, its own headers policy, and only the headers and cookie it needs.
# /_platform/v1/data/* goes to the live data gate (apps_data.tf) first: cached briefly.
#
# Builds share bitterbridge.net with whatever else lives there, so a build's
# script could set a cookie for .bitterbridge.net; nothing there uses cookies.
#
# The deploy role is trusted only for pushes to BottomUpAI/builds main, by
# exact match. The workflow there copies files and runs nothing from the repo,
# but whoever can push to that main (the builder's deploy key) could change the
# workflow, so the real bound is this role's policy: the build bucket, the
# apps registry (registry/* only) and an invalidation of the build
# distribution.
locals {
  build_zone           = "bitterbridge.net"
  build_domain         = "build.${local.build_zone}"
  build_deploy_subject = "repo:BottomUpAI@345462692/builds@1504658334:ref:refs/heads/main"
}

data "aws_route53_zone" "build" {
  name         = local.build_zone
  private_zone = false
}

resource "aws_s3_bucket" "build" {
  bucket = local.build_domain
}

resource "aws_s3_bucket_public_access_block" "build" {
  bucket                  = aws_s3_bucket.build.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "build" {
  bucket = aws_s3_bucket.build.id

  rule {
    id     = "abort-stale-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_policy" "build" {
  bucket     = aws_s3_bucket.build.id
  depends_on = [aws_s3_bucket_public_access_block.build]

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.build.arn}/*"
      Condition = {
        StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.build.arn }
      }
    }]
  })
}

resource "aws_acm_certificate" "build" {
  domain_name       = "*.${local.build_domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "build_acm_validation" {
  for_each = {
    for o in aws_acm_certificate.build.domain_validation_options : o.domain_name => {
      name   = o.resource_record_name
      record = o.resource_record_value
      type   = o.resource_record_type
    }
  }

  # The zone isn't terraform's: never overwrite a record someone else made.
  allow_overwrite = false
  zone_id         = data.aws_route53_zone.build.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
}

resource "aws_acm_certificate_validation" "build" {
  certificate_arn         = aws_acm_certificate.build.arn
  validation_record_fqdns = [for record in aws_route53_record.build_acm_validation : record.fqdn]
}

resource "aws_cloudfront_origin_access_control" "build" {
  name                              = local.build_domain
  description                       = "${local.build_domain} build bot sites"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_function" "build_viewer_request" {
  name    = "build-bitterbridge-net-viewer-request"
  runtime = "cloudfront-js-2.0"
  comment = "Build host -> bucket prefix; directory index rewrite"
  publish = true
  code    = file("${path.module}/build/viewer_request.js")
}

resource "aws_cloudfront_response_headers_policy" "build" {
  name = "build-bitterbridge-net-headers"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }

    content_type_options {
      override = true
    }

    frame_options {
      frame_option = "DENY"
      override     = true
    }

    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }

    content_security_policy {
      content_security_policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
      override                = true
    }
  }

  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = "camera=(), microphone=(), geolocation=(), payment=()"
      override = true
    }

    items {
      header   = "X-Robots-Tag"
      value    = "noindex, nofollow"
      override = true
    }

    # Browsers check with the CDN on every load, so a link to a new version
    # never opens an old copy. Revalidation is cheap: S3 answers with an ETag.
    items {
      header   = "Cache-Control"
      value    = "no-cache"
      override = false
    }
  }
}

# Sets x-akmon-app from the host, dropping any client value, and drops any
# client X-Origin-Verify.
resource "aws_cloudfront_function" "build_platform_request" {
  name    = "build-bitterbridge-net-platform-request"
  runtime = "cloudfront-js-2.0"
  comment = "Build host -> x-akmon-app for /_platform/*"
  publish = true
  code    = file("${path.module}/build/platform_request.js")
}

# Only what the platform reads goes to it. Host is left out on purpose: the
# function URL needs its own.
resource "aws_cloudfront_origin_request_policy" "build_platform" {
  name    = "build-bitterbridge-net-platform"
  comment = "App platform: the headers and cookies it needs, and the query"

  headers_config {
    header_behavior = "whitelist"
    headers {
      items = ["Origin", "X-Platform", "Content-Type", "x-akmon-app", "CloudFront-Viewer-Address"]
    }
  }

  cookies_config {
    cookie_behavior = "whitelist"
    # The session, and the short-lived pre-login cookie that binds a login's
    # callback to the browser that started it.
    cookies {
      items = ["__Host-akmon_session", "__Host-akmon_login"]
    }
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}

# The interview page's own: CloudFront allows ten headers in a policy, and this is ten. X-Iv-*: lefford's signed calls (they carry no
# X-Platform here; the signature stands in for it). Sec-Fetch-*: so the page can refuse background requests from other sites.
resource "aws_cloudfront_origin_request_policy" "build_interview" {
  name    = "build-bitterbridge-net-interview"
  comment = "The interview page: the ten headers and three cookies it needs, and the query"

  headers_config {
    header_behavior = "whitelist"
    headers {
      items = ["Origin", "Content-Type", "x-akmon-app", "CloudFront-Viewer-Address", "X-Iv-Ts", "X-Iv-Nonce", "X-Iv-Sig", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest"]
    }
  }

  cookies_config {
    cookie_behavior = "whitelist"
    # __Host-iv_ret: which link was open (ten minutes; a link, not a credential).
    cookies {
      items = ["__Host-akmon_session", "__Host-akmon_login", "__Host-iv_ret"]
    }
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}

resource "aws_cloudfront_response_headers_policy" "build_platform" {
  name = "build-bitterbridge-net-platform"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }

    content_type_options {
      override = true
    }

    content_security_policy {
      content_security_policy = "default-src 'none'; frame-ancestors 'none'"
      override                = true
    }
  }

  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "no-store"
      override = true
    }

    items {
      header   = "X-Robots-Tag"
      value    = "noindex, nofollow"
      override = true
    }
  }
}

# The pictures the platform serves: like the platform's headers, except that Cache-Control is the origin's own when it sends one
# (private, a week: a picture never changes under its id), and no-store only when it sends none, as for an error.
resource "aws_cloudfront_response_headers_policy" "build_platform_media" {
  name    = "build-bitterbridge-net-platform-media"
  comment = "App platform pictures: the origin's Cache-Control wins, no-store when it sends none"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }

    content_type_options {
      override = true
    }

    content_security_policy {
      content_security_policy = "default-src 'none'; frame-ancestors 'none'"
      override                = true
    }
  }

  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "no-store"
      override = false
    }

    items {
      header   = "X-Robots-Tag"
      value    = "noindex, nofollow"
      override = true
    }
  }
}

resource "aws_cloudfront_response_headers_policy" "build_interview" {
  name    = "build-bitterbridge-net-interview"
  comment = "The interview page: like the platform, but it sets its own Content-Security-Policy"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }

    content_type_options {
      override = true
    }
  }

  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "no-store"
      override = true
    }

    items {
      header   = "X-Robots-Tag"
      value    = "noindex, nofollow"
      override = true
    }
  }
}

resource "aws_cloudfront_distribution" "build" {
  enabled          = true
  comment          = "Build bot sites (${local.build_domain})"
  aliases          = ["*.${local.build_domain}"]
  price_class      = "PriceClass_100"
  http_version     = "http2and3"
  is_ipv6_enabled  = true
  retain_on_delete = false

  origin {
    origin_id                = "build-s3"
    domain_name              = aws_s3_bucket.build.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.build.id
  }

  origin {
    origin_id   = "apps-platform"
    domain_name = trimsuffix(trimprefix(aws_lambda_function_url.apps_platform.function_url, "https://"), "/")

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
      # The login callback runs up to its 50 s deadline (platform/src/auth.mjs); 60 is the most without a quota request.
      origin_read_timeout = 60
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = random_password.apps_origin_secret.result
    }
  }

  # Live data (apps_data.tf): the gate Lambda, same secret header as apps-platform.
  origin {
    origin_id   = "apps-data"
    domain_name = trimsuffix(trimprefix(aws_lambda_function_url.apps_data_gate.function_url, "https://"), "/")

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
      # The gate gives up on the fetcher at 4 s and its own timeout is 5 s.
      origin_read_timeout = 10
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = random_password.apps_origin_secret.result
    }
  }

  default_cache_behavior {
    target_origin_id           = "build-s3"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    viewer_protocol_policy     = "redirect-to-https"
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6" # CachingOptimized
    response_headers_policy_id = aws_cloudfront_response_headers_policy.build.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.build_viewer_request.arn
    }
  }

  # Live data. Before /_platform/*: the first matching behavior wins, in the order written here.
  ordered_cache_behavior {
    path_pattern               = "/_platform/v1/data/*"
    target_origin_id           = "apps-data"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    viewer_protocol_policy     = "https-only"
    cache_policy_id            = aws_cloudfront_cache_policy.build_data.id
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.build_data.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.build_data.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.build_platform_request.arn
    }
  }

  # The interview page (platform/src/interview.mjs): the platform's behavior, with the page's own CSP.
  ordered_cache_behavior {
    path_pattern               = "/_platform/v1/interview/*"
    target_origin_id           = "apps-platform"
    allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    viewer_protocol_policy     = "https-only"
    cache_policy_id            = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.build_interview.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.build_interview.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.build_platform_request.arn
    }
  }

  # The platform's pictures (GET /_platform/v1/media/<id>): the platform's behavior, but the answer's own Cache-Control reaches the browser.
  ordered_cache_behavior {
    path_pattern               = "/_platform/v1/media/*"
    target_origin_id           = "apps-platform"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    viewer_protocol_policy     = "https-only"
    cache_policy_id            = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled: the edge keeps nothing, only the browser does
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.build_platform.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.build_platform_media.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.build_platform_request.arn
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/_platform/*"
    target_origin_id           = "apps-platform"
    allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    viewer_protocol_policy     = "https-only"
    cache_policy_id            = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.build_platform.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.build_platform.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.build_platform_request.arn
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.build.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "build" {
  for_each = toset(["A", "AAAA"])

  zone_id = data.aws_route53_zone.build.zone_id
  name    = "*.${local.build_domain}"
  type    = each.value

  alias {
    name                   = aws_cloudfront_distribution.build.domain_name
    zone_id                = aws_cloudfront_distribution.build.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_iam_role" "builds_deploy" {
  name        = "BottomUpAI-builds-deploy"
  description = "Copies build bot sites from BottomUpAI/builds main to the build bucket."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_provider_arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = local.build_deploy_subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "builds_deploy" {
  name = "deploy"
  role = aws_iam_role.builds_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.build.arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.build.arn}/*"
      },
      {
        # The deploy workflow copies each app's manifest to the registry.
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.apps.arn}/registry/*"
      },
      {
        Effect   = "Allow"
        Action   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
        Resource = aws_cloudfront_distribution.build.arn
      },
    ]
  })
}

resource "github_actions_variable" "build_bucket" {
  repository    = "builds"
  variable_name = "BUILD_BUCKET"
  value         = aws_s3_bucket.build.bucket
}

resource "github_actions_variable" "build_distribution_id" {
  repository    = "builds"
  variable_name = "BUILD_DISTRIBUTION_ID"
  value         = aws_cloudfront_distribution.build.id
}

resource "github_actions_variable" "apps_bucket" {
  repository    = "builds"
  variable_name = "APPS_BUCKET"
  value         = aws_s3_bucket.apps.bucket
}

resource "github_actions_variable" "build_deploy_role" {
  repository    = "builds"
  variable_name = "BUILD_DEPLOY_ROLE"
  value         = aws_iam_role.builds_deploy.arn
}
