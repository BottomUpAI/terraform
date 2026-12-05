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
