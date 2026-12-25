# Assertions on modules/static_site, run against mocked AWS (nothing is created).

mock_provider "aws" {
  # The real provider knows domain_validation_options at plan time; mocks
  # need override_during = plan to match that.
  mock_resource "aws_acm_certificate" {
    override_during = plan
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
      # Fixed, not random: the apply run (extra_origins_pds) re-reads a plan-time override.
      id                  = "00000000-0000-0000-0000-000000000000"
      key_algorithm       = "RSA_2048"
      not_before          = "2026-01-01T00:00:00Z"
      not_after           = "2027-01-01T00:00:00Z"
      renewal_eligibility = "INELIGIBLE"
      type                = "AMAZON_ISSUED"
      region              = "us-east-1"
      status              = "PENDING_VALIDATION"
      domain_validation_options = [
        {
          domain_name           = "bottomuplabs.ai"
          resource_record_name  = "_a.bottomuplabs.ai."
          resource_record_type  = "CNAME"
          resource_record_value = "_a.acm-validations.aws."
        },
        {
          domain_name           = "www.bottomuplabs.ai"
          resource_record_name  = "_b.www.bottomuplabs.ai."
          resource_record_type  = "CNAME"
          resource_record_value = "_b.acm-validations.aws."
        },
      ]
    }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = {
      certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn            = "arn:aws:cloudfront::123456789012:distribution/E000000000000"
      domain_name    = "d000000000000.cloudfront.net"
      hosted_zone_id = "Z2FDTNDATAQYW2"
    }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = {
      arn = "arn:aws:cloudfront::123456789012:function/bottomuplabs-viewer-request"
    }
  }
  mock_resource "aws_s3_bucket" {
    defaults = {
      arn                         = "arn:aws:s3:::bottomuplabs.ai"
      bucket_domain_name          = "bottomuplabs.ai.logs.s3.amazonaws.com"
      bucket_regional_domain_name = "bottomuplabs.ai.s3.us-east-1.amazonaws.com"
    }
  }
}

variables {
  domain_name             = "bottomuplabs.ai"
  zone_id                 = "Z0527416UQ24D0DBN61W"
  content_security_policy = "default-src 'self'"
}

run "static_site" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  assert {
    condition     = aws_cloudfront_distribution.this.restrictions[0].geo_restriction[0].restriction_type == "none"
    error_message = "No geo restriction: readers are worldwide."
  }

  assert {
    condition     = aws_cloudfront_distribution.this.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https"
    error_message = "Viewers must be redirected to HTTPS."
  }

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.site.block_public_acls,
      aws_s3_bucket_public_access_block.site.block_public_policy,
      aws_s3_bucket_public_access_block.site.ignore_public_acls,
      aws_s3_bucket_public_access_block.site.restrict_public_buckets,
    ])
    error_message = "The site bucket must be fully private."
  }

  assert {
    condition     = toset(aws_cloudfront_distribution.this.aliases) == toset(["bottomuplabs.ai", "www.bottomuplabs.ai"])
    error_message = "Aliases must be exactly apex and www."
  }

  assert {
    condition = length(aws_cloudfront_distribution.this.custom_error_response) > 0 && alltrue([
      for r in aws_cloudfront_distribution.this.custom_error_response :
      r.response_code == 404 && r.response_page_path == "/404.html"
    ])
    error_message = "Missing pages must return a real 404 with /404.html."
  }

  assert {
    condition = (
      length(aws_cloudfront_distribution.this.default_cache_behavior[0].function_association) == 1 &&
      one(aws_cloudfront_distribution.this.default_cache_behavior[0].function_association).event_type == "viewer-request"
    )
    error_message = "Exactly one viewer-request function must be attached."
  }

  assert {
    condition     = aws_cloudfront_response_headers_policy.this.security_headers_config[0].strict_transport_security[0].access_control_max_age_sec == 63072000
    error_message = "HSTS max-age must be two years."
  }

  assert {
    condition     = toset(keys(aws_route53_record.alias)) == toset(["apex-A", "apex-AAAA", "www-A", "www-AAAA"])
    error_message = "Apex and www need both A and AAAA aliases."
  }

  assert {
    condition = (
      strcontains(aws_cloudfront_function.viewer_request.code, "var DOMAIN = \"bottomuplabs.ai\";") &&
      strcontains(aws_cloudfront_function.viewer_request.code, "\"true\" === \"true\"") &&
      !strcontains(aws_cloudfront_function.viewer_request.code, "{{")
    )
    error_message = "By default the function redirects www to the domain."
  }

  # extra_origins is empty by default: the distribution is exactly what it was before the input existed.
  assert {
    condition     = length(aws_cloudfront_distribution.this.origin) == 1 && one(aws_cloudfront_distribution.this.origin).origin_id == "site-s3"
    error_message = "By default the distribution has exactly one origin, the site's S3 bucket."
  }

  assert {
    condition     = length(aws_cloudfront_distribution.this.ordered_cache_behavior) == 0
    error_message = "By default there are no ordered cache behaviors."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.this.default_cache_behavior[0].target_origin_id == "site-s3" &&
      aws_cloudfront_distribution.this.default_cache_behavior[0].cache_policy_id == "658327ea-f89d-4fab-a63d-7e88639e58f6" &&
      aws_cloudfront_distribution.this.default_cache_behavior[0].allowed_methods == toset(["GET", "HEAD", "OPTIONS"])
    )
    error_message = "The default behavior is the site's: S3 origin, CachingOptimized, read-only methods."
  }
}

# A subdomain site: no www form at all.
run "static_site_without_www" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    domain_name  = "blog.bottomuplabs.ai"
    redirect_www = false
  }

  assert {
    condition     = toset(aws_cloudfront_distribution.this.aliases) == toset(["blog.bottomuplabs.ai"])
    error_message = "Without www, the only alias is the domain itself."
  }

  assert {
    condition     = length(aws_acm_certificate.this.subject_alternative_names) == 0
    error_message = "Without www, the certificate has no SANs."
  }

  assert {
    condition     = toset(keys(aws_route53_record.alias)) == toset(["apex-A", "apex-AAAA"])
    error_message = "Without www, only the domain's own A and AAAA aliases exist."
  }

  assert {
    condition = (
      strcontains(aws_cloudfront_function.viewer_request.code, "var DOMAIN = \"blog.bottomuplabs.ai\";") &&
      strcontains(aws_cloudfront_function.viewer_request.code, "\"false\" === \"true\"") &&
      !strcontains(aws_cloudfront_function.viewer_request.code, "{{")
    )
    error_message = "The function is rendered for this domain with the redirect off."
  }

  assert {
    condition     = aws_cloudfront_function.viewer_request.name == "blog-bottomuplabs-ai-viewer-request"
    error_message = "The function name comes from the domain."
  }
}

# ---- extra_origins ----------------------------------------------------------------------------------------

# The PDS at the apex: one HTTPS-only custom origin and four behaviors in front of the default one.
# Applied (against the mocks; nothing real is touched) so that the origin set is fully known: at plan time its
# computed members (connection attempts, timeouts) are unknown and a set of two unknown-bearing objects has no length.
run "extra_origins_pds" {
  command = apply

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins = {
        pds-origin = { domain_name = "pds-origin.bottomuplabs.ai", read_timeout = 60 }
      }
      behaviors = [
        for p in ["/xrpc/*", "/.well-known/oauth-*", "/oauth/*", "/@atproto/*"] : {
          path_pattern             = p
          origin                   = "pds-origin"
          cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
          origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # AllViewerExceptHostHeader
          allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
        }
      ]
    }
  }

  assert {
    condition     = length(aws_cloudfront_distribution.this.origin) == 2
    error_message = "The S3 origin plus exactly one extra origin."
  }

  assert {
    condition     = one(output.extra_origin_ids) == "pds-origin" && length(output.extra_behavior_paths) == 4
    error_message = "The module's outputs report the extra origin and the four behaviors."
  }

  assert {
    condition = (
      length([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "site-s3"]) == 1 &&
      one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "site-s3"]).origin_access_control_id != ""
    )
    error_message = "The S3 origin is still there, still through the origin access control."
  }

  assert {
    condition = (
      one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "pds-origin"]).domain_name == "pds-origin.bottomuplabs.ai" &&
      one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "pds-origin"]).custom_origin_config[0].origin_protocol_policy == "https-only" &&
      one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "pds-origin"]).custom_origin_config[0].origin_ssl_protocols == toset(["TLSv1.2"]) &&
      one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "pds-origin"]).custom_origin_config[0].origin_read_timeout == 60
    )
    error_message = "The PDS origin is a custom origin, HTTPS only, TLS 1.2, with the given read timeout."
  }

  # List order is evaluation order.
  assert {
    condition = [for b in aws_cloudfront_distribution.this.ordered_cache_behavior : b.path_pattern] == [
      "/xrpc/*", "/.well-known/oauth-*", "/oauth/*", "/@atproto/*"
    ]
    error_message = "Exactly the four behaviors, in the order given."
  }

  assert {
    condition = alltrue([
      for b in aws_cloudfront_distribution.this.ordered_cache_behavior : (
        b.target_origin_id == "pds-origin" &&
        b.cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" &&
        b.origin_request_policy_id == "b689b0a8-53d0-40ab-baf2-68738e2966ac" &&
        b.allowed_methods == toset(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]) &&
        b.viewer_protocol_policy == "redirect-to-https" &&
        b.compress == false
      )
    ])
    error_message = "Each PDS behavior: PDS origin, CachingDisabled, AllViewerExceptHostHeader, all methods, HTTPS redirect, no compression."
  }

  assert {
    condition = alltrue([
      for b in aws_cloudfront_distribution.this.ordered_cache_behavior : (
        length(b.function_association) == 0 &&
        length(b.lambda_function_association) == 0 &&
        (b.response_headers_policy_id == null || b.response_headers_policy_id == "")
      )
    ])
    error_message = "No function and no response-headers policy on an extra behavior: the site's CSP and viewer rewrite must not reach it."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.this.default_cache_behavior[0].target_origin_id == "site-s3" &&
      aws_cloudfront_distribution.this.default_cache_behavior[0].cache_policy_id == "658327ea-f89d-4fab-a63d-7e88639e58f6" &&
      length(aws_cloudfront_distribution.this.default_cache_behavior[0].function_association) == 1 &&
      aws_cloudfront_distribution.this.default_cache_behavior[0].response_headers_policy_id == aws_cloudfront_response_headers_policy.this.id
    )
    error_message = "The default behavior is untouched: still the site's, with its function and its headers policy."
  }

  assert {
    condition = length(aws_cloudfront_distribution.this.custom_error_response) == 2 && alltrue([
      for r in aws_cloudfront_distribution.this.custom_error_response : r.response_code == 404 && r.response_page_path == "/404.html"
    ])
    error_message = "The distribution-wide error pages are unchanged (and documented to reach the extra origins)."
  }
}

# A site without the input is not affected by another site having it: the blog keeps one origin.
run "extra_origins_blog_unaffected" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    domain_name  = "blog.bottomuplabs.ai"
    redirect_www = false
  }

  assert {
    condition     = length(aws_cloudfront_distribution.this.origin) == 1 && length(aws_cloudfront_distribution.this.ordered_cache_behavior) == 0 && length(output.extra_origin_ids) == 0 && length(output.extra_behavior_paths) == 0
    error_message = "A site that sets nothing has one origin and no ordered behaviors."
  }
}

# Behaviors may be a different shape: defaults for the optional fields.
run "extra_origins_defaults" {
  command = apply

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { api = { domain_name = "api.example.com" } }
      behaviors = [{ path_pattern = "/api/*", origin = "api", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  assert {
    condition = (
      one(aws_cloudfront_distribution.this.ordered_cache_behavior).allowed_methods == toset(["GET", "HEAD", "OPTIONS"]) &&
      one(aws_cloudfront_distribution.this.ordered_cache_behavior).viewer_protocol_policy == "redirect-to-https" &&
      one(aws_cloudfront_distribution.this.ordered_cache_behavior).origin_request_policy_id == null &&
      one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "api"]).custom_origin_config[0].origin_read_timeout == 30
    )
    error_message = "Defaults: read-only methods, HTTPS redirect, no origin request policy, 30 s read timeout."
  }
}

run "extra_origins_rejects_origin_is_own_domain" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { self = { domain_name = "bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "self", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the site's own domain.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_is_own_www" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { self = { domain_name = "www.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "self", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the site's www form.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_uppercase" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "PDS-Origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: an uppercase domain.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_with_scheme" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "https://pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: a URL instead of a name.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_single_label" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "localhost" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: a one-label name.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_id_site_s3" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { site-s3 = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "site-s3", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the id of the S3 origin.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_id_bad" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { PDS = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "PDS", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: an origin id with uppercase.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_timeout_out_of_range" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai", read_timeout = 121 } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: a read timeout over 120.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_behavior_undeclared_origin" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [
        { path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" },
        { path_pattern = "/y/*", origin = "nope", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" },
      ]
    }
  }

  # Rejected: a behavior for an origin that is not declared.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_unused" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" }, spare = { domain_name = "spare.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: an origin no behavior uses.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_catch_all" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the pattern /*.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_star" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the pattern *.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_double_star" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/**", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the first path segment starts with a wildcard (/**).
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_star_extension" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/*.json", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the first path segment starts with a wildcard (/*.json).
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_double_slash_star" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "//*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the first path segment starts with a wildcard (//*).
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_star_then_path" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/*/x", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the first path segment starts with a wildcard (/*/x).
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_star_prefix" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/*xrpc/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: the first path segment starts with a wildcard (/*xrpc/*).
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_empty" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: an empty pattern.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_no_slash" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "xrpc/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: a pattern with no leading slash.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_extension" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "*.json", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" }]
    }
  }

  # Rejected: a pattern that starts with a star (an extension match).
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_pattern_duplicate" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [
        { path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" },
        { path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" },
      ]
    }
  }

  # Rejected: a duplicated pattern.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_methods_not_a_cloudfront_set" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", allowed_methods = ["GET", "POST"] }]
    }
  }

  # Rejected: a method set CloudFront does not accept.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_viewer_allow_all" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", viewer_protocol_policy = "allow-all" }]
    }
  }

  # Rejected: viewer_protocol_policy allow-all.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_cache_policy_not_an_id" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "CachingDisabled" }]
    }
  }

  # Rejected: a cache policy that is not an id.
  expect_failures = [var.extra_origins]
}

run "extra_origins_rejects_origin_request_policy_not_an_id" {
  command = plan

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins   = { o = { domain_name = "pds-origin.bottomuplabs.ai" } }
      behaviors = [{ path_pattern = "/x/*", origin = "o", cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", origin_request_policy_id = "AllViewer" }]
    }
  }

  # Rejected: an origin request policy that is not an id.
  expect_failures = [var.extra_origins]
}

# There is no way to attach the site's function or headers policy, or a plain-HTTP origin. Terraform drops attributes
# an object type does not declare, so a caller who tries gets nothing, not an error: assert that nothing arrives.
run "extra_origins_ignores_attributes_it_does_not_declare" {
  command = apply

  module {
    source = "./modules/static_site"
  }

  variables {
    extra_origins = {
      origins = { o = { domain_name = "pds-origin.bottomuplabs.ai", origin_protocol_policy = "http-only" } }
      behaviors = [{
        path_pattern                = "/x/*"
        origin                      = "o"
        cache_policy_id             = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
        response_headers_policy_id  = "67f7725c-6f97-4210-82d7-5512b31e9d03"
        function_association        = [{ event_type = "viewer-request", function_arn = "arn:aws:cloudfront::123456789012:function/x" }]
        lambda_function_association = [{ event_type = "viewer-request", lambda_arn = "arn:aws:lambda:us-east-1:123456789012:function:x:1" }]
      }]
    }
  }

  assert {
    condition = (
      one(aws_cloudfront_distribution.this.ordered_cache_behavior).response_headers_policy_id == null ||
      one(aws_cloudfront_distribution.this.ordered_cache_behavior).response_headers_policy_id == ""
    )
    error_message = "A response-headers policy passed to an extra behavior must not reach the distribution."
  }

  assert {
    condition = (
      length(one(aws_cloudfront_distribution.this.ordered_cache_behavior).function_association) == 0 &&
      length(one(aws_cloudfront_distribution.this.ordered_cache_behavior).lambda_function_association) == 0
    )
    error_message = "A function passed to an extra behavior must not reach the distribution."
  }

  assert {
    condition     = one([for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "o"]).custom_origin_config[0].origin_protocol_policy == "https-only"
    error_message = "An origin protocol policy passed to an extra origin must not reach the distribution: it stays https-only."
  }
}
