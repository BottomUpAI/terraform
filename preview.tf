# PR previews for BottomUpAI/site (Nathan's call, Dec 19: public previews).
#
# One private bucket, one distribution with a wildcard certificate, and one
# wildcard record: pr-<N>[-blog|-wiki|-notebooks].preview.bottomuplabs.ai. A
# viewer-request function maps the host to the bucket prefix pr-<N>/<site>/
# (preview/viewer_request.js). Every response says noindex. The site repo's
# preview workflow uploads on each pull request push and deletes on close;
# objects also expire after 30 days, in case a cleanup is missed.
#
# The preview role is trusted only for pull_request runs of BottomUpAI/site,
# by exact match. GitHub gives no OIDC token to fork or Dependabot pull
# requests, and the workflow skips them too. A same-repo branch author could
# reach it by editing the workflow, so its reach is kept small: it can write
# only pr-*/ in this bucket and invalidate this distribution, never a live site.
locals {
  preview_domain  = "preview.${local.domain_name}"
  preview_subject = "repo:BottomUpAI@345462692/site@1432185918:pull_request"
}

resource "aws_s3_bucket" "preview" {
  bucket = local.preview_domain
}

resource "aws_s3_bucket_public_access_block" "preview" {
  bucket                  = aws_s3_bucket.preview.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "preview" {
  bucket = aws_s3_bucket.preview.id

  rule {
    id     = "expire-previews"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_policy" "preview" {
  bucket     = aws_s3_bucket.preview.id
  depends_on = [aws_s3_bucket_public_access_block.preview]

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudFrontRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.preview.arn}/*"
      Condition = {
        StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.preview.arn }
      }
    }]
  })
}

resource "aws_acm_certificate" "preview" {
  domain_name       = "*.${local.preview_domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "preview_acm_validation" {
  for_each = {
    for o in aws_acm_certificate.preview.domain_validation_options : o.domain_name => {
      name   = o.resource_record_name
      record = o.resource_record_value
      type   = o.resource_record_type
    }
  }

  allow_overwrite = true
  zone_id         = aws_route53_zone.this.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 60
  records         = [each.value.record]
}

resource "aws_acm_certificate_validation" "preview" {
  certificate_arn         = aws_acm_certificate.preview.arn
  validation_record_fqdns = [for record in aws_route53_record.preview_acm_validation : record.fqdn]
}

resource "aws_cloudfront_origin_access_control" "preview" {
  name                              = local.preview_domain
  description                       = "${local.preview_domain} PR preview bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_function" "preview_viewer_request" {
  name    = "preview-bottomuplabs-ai-viewer-request"
  runtime = "cloudfront-js-2.0"
  comment = "PR preview host -> bucket prefix; directory index rewrite"
  publish = true
  code    = file("${path.module}/preview/viewer_request.js")
}

# The live sites' headers, plus noindex: a preview is public but never indexed.
resource "aws_cloudfront_response_headers_policy" "preview" {
  name = "preview-bottomuplabs-ai-headers"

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
      content_security_policy = local.content_security_policy
      override                = true
    }
  }

  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = "camera=(), microphone=(), geolocation=(), interest-cohort=()"
      override = true
    }

    items {
      header   = "X-Robots-Tag"
      value    = "noindex, nofollow"
      override = true
    }
  }
}

resource "aws_cloudfront_distribution" "preview" {
  enabled          = true
  comment          = "PR previews (${local.preview_domain})"
  aliases          = ["*.${local.preview_domain}"]
  price_class      = "PriceClass_100"
  http_version     = "http2and3"
  is_ipv6_enabled  = true
  retain_on_delete = false

  origin {
    origin_id                = "preview-s3"
    domain_name              = aws_s3_bucket.preview.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.preview.id
  }

  default_cache_behavior {
    target_origin_id           = "preview-s3"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    viewer_protocol_policy     = "redirect-to-https"
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6" # CachingOptimized
    response_headers_policy_id = aws_cloudfront_response_headers_policy.preview.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.preview_viewer_request.arn
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.preview.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "preview" {
  for_each = toset(["A", "AAAA"])

  zone_id = aws_route53_zone.this.zone_id
  name    = "*.${local.preview_domain}"
  type    = each.value

  alias {
    name                   = aws_cloudfront_distribution.preview.domain_name
    zone_id                = aws_cloudfront_distribution.preview.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_iam_role" "site_preview" {
  name        = "BottomUpAI-site-preview"
  description = "Uploads PR previews of BottomUpAI/site (pull_request runs only)."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_provider_arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = local.preview_subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "site_preview" {
  name = "preview"
  role = aws_iam_role.site_preview.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = ["s3:ListBucket"]
        Resource  = aws_s3_bucket.preview.arn
        Condition = { StringLike = { "s3:prefix" = ["pr-*"] } }
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.preview.arn}/pr-*"
      },
      {
        Effect   = "Allow"
        Action   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
        Resource = aws_cloudfront_distribution.preview.arn
      },
    ]
  })
}

resource "github_actions_variable" "preview_bucket" {
  repository    = "site"
  variable_name = "PREVIEW_BUCKET"
  value         = aws_s3_bucket.preview.bucket
}

resource "github_actions_variable" "preview_distribution_id" {
  repository    = "site"
  variable_name = "PREVIEW_DISTRIBUTION_ID"
  value         = aws_cloudfront_distribution.preview.id
}

resource "github_actions_variable" "preview_deploy_role" {
  repository    = "site"
  variable_name = "PREVIEW_DEPLOY_ROLE"
  value         = aws_iam_role.site_preview.arn
}
