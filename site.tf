locals {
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

module "site" {
  source = "./modules/static_site"

  domain_name             = local.domain_name
  zone_id                 = aws_route53_zone.this.zone_id
  content_security_policy = local.content_security_policy

  # NOT ENABLED. The atproto PDS routes (enable in its own PR, after pds-origin.bottomuplabs.ai resolves and
  # answers, and after the distribution's pricing plan has been checked: modules/static_site/README.md).
  # Undo: remove it again. The apex distribution then loses one origin and four behaviors, nothing else.
  #
  # extra_origins = {
  #   origins = {
  #     pds-origin = { domain_name = "pds-origin.${local.domain_name}", read_timeout = 60 }
  #   }
  #   behaviors = [
  #     for p in ["/xrpc/*", "/.well-known/oauth-*", "/oauth/*", "/@atproto/*"] : {
  #       path_pattern             = p
  #       origin                   = "pds-origin"
  #       cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
  #       origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac" # AllViewerExceptHostHeader
  #       allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
  #     }
  #   ]
  # }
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
