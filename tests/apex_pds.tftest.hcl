# The apex's PDS routing (site.tf) through the REAL modules/static_site (no override of module.site): the value
# must pass the module's type conversion and validation, on and off. Mocked providers; nothing is created.

mock_provider "aws" {
  # preview.tf: the real provider knows domain_validation_options at plan time.
  mock_resource "aws_acm_certificate" {
    override_during = plan
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000009"
      domain_validation_options = [{
        domain_name           = "*.preview.bottomuplabs.ai"
        resource_record_name  = "_p.preview.bottomuplabs.ai."
        resource_record_type  = "CNAME"
        resource_record_value = "_p.acm-validations.aws."
      }]
    }
  }
  mock_resource "aws_cloudfront_distribution" {
    override_during = plan
    defaults = {
      arn            = "arn:aws:cloudfront::123456789012:distribution/E000000000009"
      id             = "E000000000009"
      domain_name    = "d000000000009.cloudfront.net"
      hosted_zone_id = "Z2FDTNDATAQYW2"
    }
  }
  mock_resource "aws_s3_bucket" {
    override_during = plan
    defaults = {
      arn                         = "arn:aws:s3:::preview.bottomuplabs.ai"
      bucket                      = "preview.bottomuplabs.ai"
      bucket_regional_domain_name = "preview.bottomuplabs.ai.s3.us-east-1.amazonaws.com"
    }
  }
}
mock_provider "github" {}
mock_provider "random" {}
mock_provider "archive" {}

# The real value is the Actions secret APPS_CONFIG; tests use the "off" config.
variables {
  apps_config = jsonencode({ platform_enabled = false, apps = {} })
}

override_module {
  target = module.repositories
  outputs = {
    repositories = { site = {}, terraform = {} }
  }
}


override_module {
  target = module.notebooks
  outputs = {
    bucket_name              = "notebooks.bottomuplabs.ai"
    bucket_arn               = "arn:aws:s3:::notebooks.bottomuplabs.ai"
    distribution_id          = "E000000000002"
    distribution_arn         = "arn:aws:cloudfront::123456789012:distribution/E000000000002"
    distribution_domain_name = "d000000000002.cloudfront.net"
  }
}

override_module {
  target = module.wiki
  outputs = {
    bucket_name              = "wiki.bottomuplabs.ai"
    bucket_arn               = "arn:aws:s3:::wiki.bottomuplabs.ai"
    distribution_id          = "E000000000003"
    distribution_arn         = "arn:aws:cloudfront::123456789012:distribution/E000000000003"
    distribution_domain_name = "d000000000003.cloudfront.net"
  }
}

override_module {
  target = module.organization_basic
  outputs = {
    github_oidc_role = "arn:aws:iam::665449637458:role/BottomUpAI-github-oidc"
  }
}

run "apex_pds_routing_default_is_off" {
  command = plan

  assert {
    condition     = length(output.apex_pds_routing.origins) == 0 && length(output.apex_pds_routing.paths) == 0
    error_message = "Merging applies, so the default routes nothing."
  }
}

run "apex_pds_routing_on" {
  command = plan

  variables {
    enable_pds = true
  }

  assert {
    condition     = output.apex_pds_routing.origins == ["pds-origin"]
    error_message = "One PDS origin."
  }

  assert {
    condition     = output.apex_pds_routing.paths == ["/xrpc/*", "/.well-known/oauth-*", "/oauth/*", "/@atproto/*"]
    error_message = "Exactly the four PDS paths, in this order (the order is CloudFront's evaluation order)."
  }
}

# The output above is built from the local; this proves the local is what module.site receives, and only module.site.
run "apex_pds_routing_is_wired_to_module_site_only" {
  command = plan

  assert {
    condition     = length(regexall("(?m)^\\s*extra_origins\\s*=", file("${path.module}/site.tf"))) == 1
    error_message = "extra_origins is set exactly once in site.tf."
  }

  assert {
    condition     = length(regexall("module \"site\" \\{[^}]*\\n  extra_origins = local\\.pds_extra_origins\\n", file("${path.module}/site.tf"))) == 1
    error_message = "...and it is module.site's, with the value of local.pds_extra_origins."
  }
}

run "apex_pds_routing_off" {
  command = plan

  variables {
    enable_pds = false
  }

  assert {
    condition     = length(output.apex_pds_routing.origins) == 0 && length(output.apex_pds_routing.paths) == 0
    error_message = "enable_pds = false gives module.site an empty extra_origins: no origin, no behavior."
  }
}
