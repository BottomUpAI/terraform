# The roles that deploy blog., wiki. and notebooks.bottomuplabs.ai,
# shaped like the site's (site_deploy_role.tf): each can replace its own site's
# files and invalidate its own distribution, and nothing else, and is trusted
# only for a main branch, by exact match.
#
#   blog       <- BottomUpAI/site       (the blog is built there, beside the apex)
#   wiki       <- BottomUpAI/site       (likewise)
#   notebooks  <- BottomUpAI/notebooks  (a push there publishes)
#              <- BottomUpAI/site       (a change to the site's code publishes too)
#
# The notebooks site is built from two repos: the notebooks, and the code in
# BottomUpAI/site that renders them. Either changing must republish it, and
# GitHub's scheduled workflows run hours late, so each repo deploys it itself.
# This gives site's main little it lacked: the deploy scripts that run with
# this role in the notebooks repo's workflow already come from site's main.
#
# Each repo also gets the bucket, distribution id and role ARN as Actions
# variables.
locals {
  notebooks_deploy_subject = "repo:BottomUpAI@345462692/notebooks@1446273547:ref:refs/heads/main"
}

resource "aws_iam_role" "blog_deploy" {
  name        = "BottomUpAI-blog-deploy"
  description = "Deploys blog.bottomuplabs.ai from BottomUpAI/site (main only)."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_provider_arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = local.site_deploy_subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "blog_deploy" {
  name = "deploy"
  role = aws_iam_role.blog_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = module.blog.bucket_arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${module.blog.bucket_arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
        Resource = module.blog.distribution_arn
      },
    ]
  })
}

resource "github_actions_variable" "blog_bucket" {
  repository    = "site"
  variable_name = "BLOG_BUCKET"
  value         = module.blog.bucket_name
}

resource "github_actions_variable" "blog_distribution_id" {
  repository    = "site"
  variable_name = "BLOG_DISTRIBUTION_ID"
  value         = module.blog.distribution_id
}

resource "github_actions_variable" "blog_deploy_role" {
  repository    = "site"
  variable_name = "BLOG_DEPLOY_ROLE"
  value         = aws_iam_role.blog_deploy.arn
}

resource "aws_iam_role" "wiki_deploy" {
  name        = "BottomUpAI-wiki-deploy"
  description = "Deploys wiki.bottomuplabs.ai from BottomUpAI/site (main only)."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_provider_arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = local.site_deploy_subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "wiki_deploy" {
  name = "deploy"
  role = aws_iam_role.wiki_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = module.wiki.bucket_arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${module.wiki.bucket_arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
        Resource = module.wiki.distribution_arn
      },
    ]
  })
}

resource "github_actions_variable" "wiki_bucket" {
  repository    = "site"
  variable_name = "WIKI_BUCKET"
  value         = module.wiki.bucket_name
}

resource "github_actions_variable" "wiki_distribution_id" {
  repository    = "site"
  variable_name = "WIKI_DISTRIBUTION_ID"
  value         = module.wiki.distribution_id
}

resource "github_actions_variable" "wiki_deploy_role" {
  repository    = "site"
  variable_name = "WIKI_DEPLOY_ROLE"
  value         = aws_iam_role.wiki_deploy.arn
}

resource "aws_iam_role" "notebooks_deploy" {
  name        = "BottomUpAI-notebooks-deploy"
  description = "Deploys notebooks.bottomuplabs.ai from BottomUpAI/notebooks or BottomUpAI/site (main only)."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc_provider_arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = [local.notebooks_deploy_subject, local.site_deploy_subject]
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "notebooks_deploy" {
  name = "deploy"
  role = aws_iam_role.notebooks_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = module.notebooks.bucket_arn
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = "${module.notebooks.bucket_arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
        Resource = module.notebooks.distribution_arn
      },
    ]
  })
}

resource "github_actions_variable" "notebooks_bucket" {
  repository    = "notebooks"
  variable_name = "NOTEBOOKS_BUCKET"
  value         = module.notebooks.bucket_name
}

resource "github_actions_variable" "notebooks_distribution_id" {
  repository    = "notebooks"
  variable_name = "NOTEBOOKS_DISTRIBUTION_ID"
  value         = module.notebooks.distribution_id
}

resource "github_actions_variable" "notebooks_deploy_role" {
  repository    = "notebooks"
  variable_name = "NOTEBOOKS_DEPLOY_ROLE"
  value         = aws_iam_role.notebooks_deploy.arn
}

# The same three, for the site repo's own deploy of the notebooks site.
resource "github_actions_variable" "site_notebooks_bucket" {
  repository    = "site"
  variable_name = "NOTEBOOKS_BUCKET"
  value         = module.notebooks.bucket_name
}

resource "github_actions_variable" "site_notebooks_distribution_id" {
  repository    = "site"
  variable_name = "NOTEBOOKS_DISTRIBUTION_ID"
  value         = module.notebooks.distribution_id
}

resource "github_actions_variable" "site_notebooks_deploy_role" {
  repository    = "site"
  variable_name = "NOTEBOOKS_DEPLOY_ROLE"
  value         = aws_iam_role.notebooks_deploy.arn
}
