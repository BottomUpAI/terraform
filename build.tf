# Sites made by the build bot (Nathan's call, Dec 20: "Yes to Akmon").
#
# Served under a domain for agent-made work, not bottomuplabs.ai: that site is
# Nathan's own voice (his call, Dec 20), so machine-built pages stay off it.
# The zone (bitterbridge.net) was created by the registrar in this account and
# is read here, not managed. Change build_zone/build_domain to move builds.
#
# Nathan DMs akmon a request; a builder on lefford makes a static site with
# Claude Code and pushes it to BottomUpAI/builds, one folder per build. That
# repo's workflow copies <name>/site/ to this bucket under <name>/, and a
# viewer-request function serves it at <name>.build.bitterbridge.net
# (build/viewer_request.js). The preview pattern (preview.tf) again: one
# private bucket, one distribution with a wildcard certificate, one wildcard
# record. Design: small-council plans/build-bot.md.
#
# Every response says noindex: a build is public to anyone with its link but
# not indexed. The CSP leaves scripts and fetch alone (builds may use CDN
# libraries and public APIs) and stops form posts, framing, plugins and <base>
# tricks. It does not stop a script sending what a page collects, so the line
# against credential-collecting pages is the builder's prompt and its checks
# (no password fields, no off-site forms), not this header.
#
# Builds share bitterbridge.net with whatever else lives there, so a build's
# script could set a cookie for .bitterbridge.net; nothing there uses cookies.
#
# The deploy role is trusted only for pushes to BottomUpAI/builds main, by
# exact match. The workflow there copies files and runs nothing from the repo,
# but whoever can push to that main (the builder's deploy key) could change the
# workflow, so the real bound is this role's policy: the build bucket and an
# invalidation of the build distribution.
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
      content_security_policy = "form-action 'none'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
      override                = true
    }
  }

  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = "camera=(), microphone=(), geolocation=(), payment=(), interest-cohort=()"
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

resource "github_actions_variable" "build_deploy_role" {
  repository    = "builds"
  variable_name = "BUILD_DEPLOY_ROLE"
  value         = aws_iam_role.builds_deploy.arn
}
