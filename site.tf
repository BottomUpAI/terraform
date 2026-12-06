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
