variable "enable_pds" {
  description = "Route the atproto PDS paths (/xrpc/*, /.well-known/oauth-*, /oauth/*, /@atproto/*) of the apex to pds-origin. false (the default) gives no origin and no behavior; changing it to true is the change, and back to false the rollback."
  type        = bool
  default     = false
}

locals {
  # The PDS paths, in CloudFront's evaluation order (the module puts them ahead of its default behavior). Keep equal to
  # local.pds_paths in small-council infra/aws-pds/terraform/locals.tf.
  pds_paths = ["/xrpc/*", "/.well-known/oauth-*", "/oauth/*", "/@atproto/*"]

  # Managed policies: CachingDisabled and AllViewerExceptHostHeader.
  pds_cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  pds_origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"

  # The value of module.site's extra_origins. The `if var.enable_pds` filters make it the empty input when false.
  pds_extra_origins = {
    origins = {
      for id in ["pds-origin"] : id => {
        domain_name  = "pds-origin.${local.domain_name}"
        read_timeout = 60
      } if var.enable_pds
    }
    behaviors = [
      for p in local.pds_paths : {
        path_pattern             = p
        origin                   = "pds-origin"
        cache_policy_id          = local.pds_cache_policy_id
        origin_request_policy_id = local.pds_origin_request_policy_id
        allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      } if var.enable_pds
    ]
  }

  # No third-party origins. wasm-unsafe-eval: WASM simulations. blob: workers.
  content_security_policy = join("; ", [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ])
}

# What the apex sends to the PDS (empty when enable_pds is false): the origins and the patterns, in order.
output "apex_pds_routing" {
  value = {
    origins = keys(local.pds_extra_origins.origins)
    paths   = [for b in local.pds_extra_origins.behaviors : b.path_pattern]
  }
}

module "site" {
  source = "./modules/static_site"

  domain_name             = local.domain_name
  zone_id                 = aws_route53_zone.this.zone_id
  content_security_policy = local.content_security_policy

  # The atproto PDS routes at the apex: one origin and four behaviors, nothing else (site-routing/README.md in
  # small-council infra/aws-pds). Merge only after pds-origin.bottomuplabs.ai resolves and answers, and after the
  # distribution's pricing plan has been checked (modules/static_site/README.md). Merging applies (CI applies main), so enable_pds
  # defaults to false and this wiring is a no-op until a later one-line PR sets the default to true. Rollback: set it back to false.
  extra_origins = local.pds_extra_origins
}

# The blog and the notebooks site: the same kind of site on a subdomain, with
# no www form. Each is deployed by its own role (subdomain_deploy_roles.tf).
module "blog" {
  source = "./modules/static_site"

  domain_name             = "blog.${local.domain_name}"
  redirect_www            = false
  zone_id                 = aws_route53_zone.this.zone_id
  content_security_policy = local.content_security_policy
}

module "wiki" {
  source = "./modules/static_site"

  domain_name             = "wiki.${local.domain_name}"
  redirect_www            = false
  zone_id                 = aws_route53_zone.this.zone_id
  content_security_policy = local.content_security_policy
}

module "notebooks" {
  source = "./modules/static_site"

  domain_name             = "notebooks.${local.domain_name}"
  redirect_www            = false
  zone_id                 = aws_route53_zone.this.zone_id
  content_security_policy = local.content_security_policy
}
