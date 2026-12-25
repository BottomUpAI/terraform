output "bucket_name" {
  value = aws_s3_bucket.site.bucket
}

output "bucket_arn" {
  value = aws_s3_bucket.site.arn
}

output "distribution_id" {
  value = aws_cloudfront_distribution.this.id
}

output "distribution_arn" {
  value = aws_cloudfront_distribution.this.arn
}

output "distribution_domain_name" {
  value = aws_cloudfront_distribution.this.domain_name
}

# What the distribution really has beyond the S3 origin and the default behavior (empty unless extra_origins is set).
output "extra_origin_ids" {
  value = sort([for o in aws_cloudfront_distribution.this.origin : o.origin_id if o.origin_id != local.origin_id])
}

output "extra_behavior_paths" {
  value = tolist([for b in aws_cloudfront_distribution.this.ordered_cache_behavior : b.path_pattern])
}
