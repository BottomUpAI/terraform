output "site_bucket_name" {
  value = module.site.bucket_name
}

output "site_distribution_id" {
  value = module.site.distribution_id
}

output "blog_bucket_name" {
  value = module.blog.bucket_name
}

output "blog_distribution_id" {
  value = module.blog.distribution_id
}

output "notebooks_bucket_name" {
  value = module.notebooks.bucket_name
}

output "notebooks_distribution_id" {
  value = module.notebooks.distribution_id
}

output "github_oidc_role" {
  value = module.organization_basic.github_oidc_role
}
