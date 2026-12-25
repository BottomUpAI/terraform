variable "domain_name" {
  description = "Domain served by this site."
  type        = string
}

variable "redirect_www" {
  description = "Also serve www.<domain_name> and redirect it to domain_name."
  type        = bool
  default     = true
}

variable "zone_id" {
  description = "Route 53 hosted zone ID for domain_name."
  type        = string
}

variable "content_security_policy" {
  description = "Content-Security-Policy header value."
  type        = string
}

variable "log_retention_days" {
  description = "Days to keep CloudFront access logs."
  type        = number
  default     = 90
}

variable "extra_origins" {
  description = <<-EOT
    Extra custom origins on this site's distribution, and the path behaviors that send traffic to them.
    Empty by default, which adds nothing: the distribution keeps its one S3 origin and no ordered behaviors.

    origins:   map of origin id => { domain_name, read_timeout, keepalive_timeout }. Every origin is a custom
               origin reached over HTTPS only, TLS 1.2 (there is no setting to loosen that). The id must not be "site-s3".
    behaviors: list, in the order CloudFront evaluates them (first matching pattern wins, and they all come before
               the default behavior, which stays the site's). Each has path_pattern, origin (an id in origins),
               cache_policy_id (required, so nothing caches by accident), and optionally origin_request_policy_id,
               allowed_methods (default GET, HEAD, OPTIONS), viewer_protocol_policy (default redirect-to-https)
               and compress (default false).

    Behaviors made here never get the site's viewer-request function or its response-headers policy: the site's CSP
    and frame DENY are for static pages and would break an application's own pages (an OAuth sign-in, say).
    The distribution's custom_error_response (403 and 404 become the site's /404.html with status 404) is
    distribution-wide and applies to these origins too.
  EOT
  type = object({
    origins = optional(map(object({
      domain_name       = string
      read_timeout      = optional(number, 30)
      keepalive_timeout = optional(number, 5)
    })), {})
    behaviors = optional(list(object({
      path_pattern             = string
      origin                   = string
      cache_policy_id          = string
      origin_request_policy_id = optional(string)
      allowed_methods          = optional(list(string), ["GET", "HEAD", "OPTIONS"])
      viewer_protocol_policy   = optional(string, "redirect-to-https")
      compress                 = optional(bool, false)
    })), [])
  })
  default  = {}
  nullable = false

  validation {
    condition = alltrue([
      for k, o in var.extra_origins.origins :
      can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", o.domain_name)) && length(o.domain_name) <= 253
    ])
    error_message = "Each extra origin's domain_name must be a lowercase DNS name with at least two labels."
  }

  validation {
    condition = alltrue([
      for k, o in var.extra_origins.origins :
      !contains([var.domain_name, "www.${var.domain_name}"], o.domain_name)
    ])
    error_message = "An extra origin must not be this site's own domain_name (or its www form): that would loop the distribution back onto itself."
  }

  validation {
    condition = alltrue([
      for k, o in var.extra_origins.origins : can(regex("^[a-z][a-z0-9-]{0,62}$", k)) && k != "site-s3"
    ])
    error_message = "Extra origin ids must be lowercase letters, digits and hyphens, starting with a letter, and must not be \"site-s3\"."
  }

  validation {
    condition = alltrue([
      for k, o in var.extra_origins.origins :
      o.read_timeout >= 1 && o.read_timeout <= 120 && o.keepalive_timeout >= 1 && o.keepalive_timeout <= 120
    ])
    error_message = "read_timeout and keepalive_timeout must be between 1 and 120 seconds."
  }

  validation {
    condition = alltrue([
      for b in var.extra_origins.behaviors : contains(keys(var.extra_origins.origins), b.origin)
    ])
    error_message = "Every behavior's origin must be an id declared in extra_origins.origins."
  }

  validation {
    condition = alltrue([
      for k in keys(var.extra_origins.origins) : contains([for b in var.extra_origins.behaviors : b.origin], k)
    ])
    error_message = "Every extra origin must be used by at least one behavior (an unused one is almost always a typo)."
  }

  validation {
    condition = alltrue([
      for b in var.extra_origins.behaviors :
      can(regex("^/[A-Za-z0-9_.*$/~@:+&-]*$", b.path_pattern)) && !can(regex("^/*[*]", b.path_pattern))
    ])
    error_message = "Each path_pattern must start with \"/\", use only CloudFront's path characters, and its first path segment must not start with a wildcard: \"/*\", \"/**\", \"/*.json\" and \"/*/x\" would catch the site's own paths (the default behavior is the site's). A leading wildcard is the same pattern with or without the leading slash in CloudFront."
  }

  validation {
    condition     = length(distinct([for b in var.extra_origins.behaviors : b.path_pattern])) == length(var.extra_origins.behaviors)
    error_message = "path_patterns must be unique (the second of two equal patterns could never match)."
  }

  validation {
    condition = alltrue([
      for b in var.extra_origins.behaviors :
      contains(
        [toset(["GET", "HEAD"]), toset(["GET", "HEAD", "OPTIONS"]), toset(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"])],
        toset(b.allowed_methods)
      )
    ])
    error_message = "allowed_methods must be one of the three sets CloudFront accepts: [GET, HEAD], [GET, HEAD, OPTIONS], or all seven (GET, HEAD, OPTIONS, PUT, POST, PATCH, DELETE)."
  }

  validation {
    condition = alltrue([
      for b in var.extra_origins.behaviors : contains(["redirect-to-https", "https-only"], b.viewer_protocol_policy)
    ])
    error_message = "viewer_protocol_policy must be redirect-to-https or https-only; never allow-all."
  }

  validation {
    condition = alltrue([
      for b in var.extra_origins.behaviors :
      can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", b.cache_policy_id)) &&
      (b.origin_request_policy_id == null || can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", b.origin_request_policy_id)))
    ])
    error_message = "cache_policy_id and origin_request_policy_id must be policy IDs (lowercase UUIDs)."
  }
}
