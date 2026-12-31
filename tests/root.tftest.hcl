# Root-module assertions with mocked providers (nothing is created).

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

# modules/static_site has its own tests (static_site.tftest.hcl).
override_module {
  target = module.site
  outputs = {
    bucket_name              = "bottomuplabs.ai"
    bucket_arn               = "arn:aws:s3:::bottomuplabs.ai"
    distribution_id          = "E000000000000"
    distribution_arn         = "arn:aws:cloudfront::123456789012:distribution/E000000000000"
    distribution_domain_name = "d000000000000.cloudfront.net"
    extra_origin_ids         = []
    extra_behavior_paths     = []
  }
}

override_module {
  target = module.blog
  outputs = {
    bucket_name              = "blog.bottomuplabs.ai"
    bucket_arn               = "arn:aws:s3:::blog.bottomuplabs.ai"
    distribution_id          = "E000000000001"
    distribution_arn         = "arn:aws:cloudfront::123456789012:distribution/E000000000001"
    distribution_domain_name = "d000000000001.cloudfront.net"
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

run "email_records" {
  command = plan

  assert {
    condition     = toset(aws_route53_record.mx.records) == toset(["10 us1-smtp.messagingengine.com.", "20 us2-smtp.messagingengine.com."])
    error_message = "MX must point at Fastmail."
  }

  assert {
    condition     = toset(aws_route53_record.spf.records) == toset(["v=spf1 include:spf.messagingengine.com ~all"])
    error_message = "SPF must include Fastmail."
  }

  assert {
    condition = alltrue([
      for i in [1, 2, 3] :
      aws_route53_record.dkim["fm${i}"].records == toset(["fm${i}.bottomuplabs.ai.dkim.fmhosted.com."])
    ])
    error_message = "fm1-3 DKIM CNAMEs must point at Fastmail."
  }

  assert {
    condition     = aws_route53_record.dmarc.name == "_dmarc.bottomuplabs.ai"
    error_message = "DMARC record must exist."
  }

  assert {
    condition     = one(aws_route53_record.dmarc.records) == "v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@tenesm.us; adkim=r; aspf=r; fo=1"
    error_message = "DMARC must quarantine failing mail and send aggregate reports to the shared address."
  }
}

run "site_deploy_variables" {
  command = plan

  assert {
    condition = (
      github_actions_variable.site_bucket.repository == "site" &&
      github_actions_variable.site_bucket.variable_name == "SITE_BUCKET" &&
      github_actions_variable.site_distribution_id.variable_name == "SITE_DISTRIBUTION_ID"
    )
    error_message = "The site repo needs SITE_BUCKET and SITE_DISTRIBUTION_ID."
  }
}

run "main_branch_rules" {
  command = plan

  assert {
    condition     = contains(keys(github_repository_ruleset.main), "terraform")
    error_message = "The terraform repo must have branch rules."
  }

  assert {
    condition = (
      github_repository_ruleset.main["terraform"].enforcement == "active" &&
      github_repository_ruleset.main["terraform"].conditions[0].ref_name[0].include == tolist(["~DEFAULT_BRANCH"])
    )
    error_message = "Rules must be enforced on the default branch."
  }

  assert {
    condition = toset([
      for c in github_repository_ruleset.main["terraform"].rules[0].required_status_checks[0].required_check : c.context
    ]) == toset(["Format", "Test", "Plan / Plan"])
    error_message = "main must require the Format, Test and Plan checks."
  }

  assert {
    condition = alltrue([
      for c in github_repository_ruleset.main["terraform"].rules[0].required_status_checks[0].required_check :
      c.integration_id == 15368
    ])
    error_message = "Required checks must come from GitHub Actions, so nothing else can satisfy them."
  }

  assert {
    condition = (
      github_repository_ruleset.main["terraform"].rules[0].deletion &&
      github_repository_ruleset.main["terraform"].rules[0].non_fast_forward &&
      length(github_repository_ruleset.main["terraform"].rules[0].pull_request) == 1
    )
    error_message = "main must be undeletable, never force-pushed, and changed only through pull requests."
  }

  assert {
    condition = (
      length(github_repository_ruleset.main["terraform"].bypass_actors) == 1 &&
      github_repository_ruleset.main["terraform"].bypass_actors[0].actor_type == "OrganizationAdmin" &&
      github_repository_ruleset.main["terraform"].bypass_actors[0].bypass_mode == "pull_request"
    )
    error_message = "Only org admins may bypass, and only by merging a pull request."
  }
}

run "site_deploy_role" {
  command = plan

  assert {
    condition = (
      one(jsondecode(aws_iam_role.site_deploy.assume_role_policy).Statement).Principal.Federated ==
      "arn:aws:iam::665449637458:oidc-provider/token.actions.githubusercontent.com"
    )
    error_message = "Only the GitHub OIDC provider may assume the site deploy role."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.site_deploy.assume_role_policy).Statement).Condition ==
      {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:BottomUpAI@345462692/site@1432185918:ref:refs/heads/main"
        }
      }
    )
    error_message = "The site deploy role must trust exactly BottomUpAI/site on main, by exact match."
  }

  assert {
    condition = toset([
      for s in jsondecode(aws_iam_role_policy.site_deploy.policy).Statement : jsonencode([sort(s.Action), s.Resource])
      ]) == toset([
      jsonencode([["s3:ListBucket"], "arn:aws:s3:::bottomuplabs.ai"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::bottomuplabs.ai/*"]),
      jsonencode([["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], "arn:aws:cloudfront::123456789012:distribution/E000000000000"]),
    ])
    error_message = "The site deploy role may only list/put/delete in the site bucket and invalidate its distribution."
  }

  assert {
    condition     = github_actions_variable.site_deploy_role.repository == "site"
    error_message = "SITE_DEPLOY_ROLE goes to the site repo."
  }

  assert {
    condition = (
      toset(keys(github_repository_ruleset.main)) == toset(["site", "terraform"]) &&
      toset([
        for c in github_repository_ruleset.main["site"].rules[0].required_status_checks[0].required_check : c.context
      ]) == toset(["Static checks", "Browser tests", "Lighthouse"])
    )
    error_message = "site's main must require Static checks, Browser tests and Lighthouse."
  }
}

run "github_pages_subdomains" {
  command = plan

  assert {
    condition     = toset(keys(aws_route53_record.github_pages)) == toset(["resume"])
    error_message = "Expected a CNAME for resume only."
  }

  assert {
    condition     = aws_route53_record.github_pages["resume"].name == "resume.bottomuplabs.ai" && tolist(aws_route53_record.github_pages["resume"].records) == tolist(["ndouglas.github.io."])
    error_message = "resume must CNAME to ndouglas.github.io."
  }

  assert {
    condition     = aws_route53_record.github_pages_challenge["ndouglas"].name == "_github-pages-challenge-ndouglas.bottomuplabs.ai" && aws_route53_record.github_pages_challenge["BottomUpAI"].name == "_github-pages-challenge-bottomupai.bottomuplabs.ai"
    error_message = "GitHub Pages verification TXT records must exist for ndouglas and BottomUpAI."
  }
}

run "blog_and_notebooks_hosts" {
  command = plan

  assert {
    condition = (
      output.blog_bucket_name == "blog.bottomuplabs.ai" && output.blog_distribution_id == "E000000000001" &&
      output.notebooks_bucket_name == "notebooks.bottomuplabs.ai" && output.notebooks_distribution_id == "E000000000002" &&
      output.wiki_bucket_name == "wiki.bottomuplabs.ai" && output.wiki_distribution_id == "E000000000003"
    )
    error_message = "Each host's bucket and distribution are exported from its own module."
  }
}

run "subdomain_deploy_roles" {
  command = plan

  assert {
    condition = (
      one(jsondecode(aws_iam_role.blog_deploy.assume_role_policy).Statement).Principal.Federated ==
      "arn:aws:iam::665449637458:oidc-provider/token.actions.githubusercontent.com"
    )
    error_message = "Only the GitHub OIDC provider may assume the blog deploy role."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.blog_deploy.assume_role_policy).Statement).Condition ==
      {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:BottomUpAI@345462692/site@1432185918:ref:refs/heads/main"
        }
      }
    )
    error_message = "The blog deploy role must trust exactly BottomUpAI/site on main, by exact match."
  }

  assert {
    condition = toset([
      for s in jsondecode(aws_iam_role_policy.blog_deploy.policy).Statement : jsonencode([sort(s.Action), s.Resource])
      ]) == toset([
      jsonencode([["s3:ListBucket"], "arn:aws:s3:::blog.bottomuplabs.ai"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::blog.bottomuplabs.ai/*"]),
      jsonencode([["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], "arn:aws:cloudfront::123456789012:distribution/E000000000001"]),
    ])
    error_message = "The blog deploy role may only list/put/delete in its own bucket and invalidate its own distribution."
  }

  assert {
    condition = (
      aws_iam_role.blog_deploy.name == "BottomUpAI-blog-deploy" &&
      github_actions_variable.blog_bucket.repository == "site" &&
      github_actions_variable.blog_bucket.variable_name == "BLOG_BUCKET" &&
      github_actions_variable.blog_bucket.value == "blog.bottomuplabs.ai" &&
      github_actions_variable.blog_distribution_id.repository == "site" &&
      github_actions_variable.blog_distribution_id.variable_name == "BLOG_DISTRIBUTION_ID" &&
      github_actions_variable.blog_distribution_id.value == "E000000000001" &&
      github_actions_variable.blog_deploy_role.repository == "site" &&
      github_actions_variable.blog_deploy_role.variable_name == "BLOG_DEPLOY_ROLE"
    )
    error_message = "The site repo gets BLOG_BUCKET, BLOG_DISTRIBUTION_ID and BLOG_DEPLOY_ROLE."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.wiki_deploy.assume_role_policy).Statement).Principal.Federated ==
      "arn:aws:iam::665449637458:oidc-provider/token.actions.githubusercontent.com"
    )
    error_message = "Only the GitHub OIDC provider may assume the wiki deploy role."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.wiki_deploy.assume_role_policy).Statement).Condition ==
      {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:BottomUpAI@345462692/site@1432185918:ref:refs/heads/main"
        }
      }
    )
    error_message = "The wiki deploy role must trust exactly BottomUpAI/site on main, by exact match."
  }

  assert {
    condition = toset([
      for s in jsondecode(aws_iam_role_policy.wiki_deploy.policy).Statement : jsonencode([sort(s.Action), s.Resource])
      ]) == toset([
      jsonencode([["s3:ListBucket"], "arn:aws:s3:::wiki.bottomuplabs.ai"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::wiki.bottomuplabs.ai/*"]),
      jsonencode([["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], "arn:aws:cloudfront::123456789012:distribution/E000000000003"]),
    ])
    error_message = "The wiki deploy role may only list/put/delete in its own bucket and invalidate its own distribution."
  }

  assert {
    condition = (
      aws_iam_role.wiki_deploy.name == "BottomUpAI-wiki-deploy" &&
      github_actions_variable.wiki_bucket.repository == "site" &&
      github_actions_variable.wiki_bucket.variable_name == "WIKI_BUCKET" &&
      github_actions_variable.wiki_bucket.value == "wiki.bottomuplabs.ai" &&
      github_actions_variable.wiki_distribution_id.repository == "site" &&
      github_actions_variable.wiki_distribution_id.variable_name == "WIKI_DISTRIBUTION_ID" &&
      github_actions_variable.wiki_distribution_id.value == "E000000000003" &&
      github_actions_variable.wiki_deploy_role.repository == "site" &&
      github_actions_variable.wiki_deploy_role.variable_name == "WIKI_DEPLOY_ROLE"
    )
    error_message = "The site repo gets WIKI_BUCKET, WIKI_DISTRIBUTION_ID and WIKI_DEPLOY_ROLE."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.notebooks_deploy.assume_role_policy).Statement).Principal.Federated ==
      "arn:aws:iam::665449637458:oidc-provider/token.actions.githubusercontent.com"
    )
    error_message = "Only the GitHub OIDC provider may assume the notebooks deploy role."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.notebooks_deploy.assume_role_policy).Statement).Condition ==
      {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = [
            "repo:BottomUpAI@345462692/notebooks@1446273547:ref:refs/heads/main",
            "repo:BottomUpAI@345462692/site@1432185918:ref:refs/heads/main",
          ]
        }
      }
    )
    error_message = "The notebooks deploy role must trust exactly BottomUpAI/notebooks and BottomUpAI/site, each on main, by exact match."
  }

  assert {
    condition = toset([
      for s in jsondecode(aws_iam_role_policy.notebooks_deploy.policy).Statement : jsonencode([sort(s.Action), s.Resource])
      ]) == toset([
      jsonencode([["s3:ListBucket"], "arn:aws:s3:::notebooks.bottomuplabs.ai"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::notebooks.bottomuplabs.ai/*"]),
      jsonencode([["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], "arn:aws:cloudfront::123456789012:distribution/E000000000002"]),
    ])
    error_message = "The notebooks deploy role may only list/put/delete in its own bucket and invalidate its own distribution."
  }

  assert {
    condition = (
      aws_iam_role.notebooks_deploy.name == "BottomUpAI-notebooks-deploy" &&
      github_actions_variable.notebooks_bucket.repository == "notebooks" &&
      github_actions_variable.notebooks_bucket.variable_name == "NOTEBOOKS_BUCKET" &&
      github_actions_variable.notebooks_bucket.value == "notebooks.bottomuplabs.ai" &&
      github_actions_variable.notebooks_distribution_id.repository == "notebooks" &&
      github_actions_variable.notebooks_distribution_id.variable_name == "NOTEBOOKS_DISTRIBUTION_ID" &&
      github_actions_variable.notebooks_distribution_id.value == "E000000000002" &&
      github_actions_variable.notebooks_deploy_role.repository == "notebooks" &&
      github_actions_variable.notebooks_deploy_role.variable_name == "NOTEBOOKS_DEPLOY_ROLE"
    )
    error_message = "The notebooks repo gets NOTEBOOKS_BUCKET, NOTEBOOKS_DISTRIBUTION_ID and NOTEBOOKS_DEPLOY_ROLE."
  }

  assert {
    condition = (
      github_actions_variable.site_notebooks_bucket.repository == "site" &&
      github_actions_variable.site_notebooks_bucket.variable_name == "NOTEBOOKS_BUCKET" &&
      github_actions_variable.site_notebooks_bucket.value == "notebooks.bottomuplabs.ai" &&
      github_actions_variable.site_notebooks_distribution_id.repository == "site" &&
      github_actions_variable.site_notebooks_distribution_id.variable_name == "NOTEBOOKS_DISTRIBUTION_ID" &&
      github_actions_variable.site_notebooks_distribution_id.value == "E000000000002" &&
      github_actions_variable.site_notebooks_deploy_role.repository == "site" &&
      github_actions_variable.site_notebooks_deploy_role.variable_name == "NOTEBOOKS_DEPLOY_ROLE"
    )
    error_message = "The site repo, which also publishes the notebooks site, gets the same three variables."
  }
}

run "pr_previews" {
  command = plan

  assert {
    condition = (
      one(jsondecode(aws_iam_role.site_preview.assume_role_policy).Statement).Condition ==
      {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:BottomUpAI@345462692/site@1432185918:pull_request"
        }
      }
    )
    error_message = "The preview role must trust exactly BottomUpAI/site's pull_request runs, by exact match."
  }

  assert {
    condition = toset([
      for s in jsondecode(aws_iam_role_policy.site_preview.policy).Statement : jsonencode([sort(s.Action), s.Resource])
      ]) == toset([
      jsonencode([["s3:ListBucket"], "arn:aws:s3:::preview.bottomuplabs.ai"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::preview.bottomuplabs.ai/pr-*"]),
      jsonencode([["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], "arn:aws:cloudfront::123456789012:distribution/E000000000009"]),
    ])
    error_message = "The preview role may only write pr-* in the preview bucket and invalidate the preview distribution."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.preview.aliases == toset(["*.preview.bottomuplabs.ai"]) &&
      aws_acm_certificate.preview.domain_name == "*.preview.bottomuplabs.ai" &&
      toset([for r in aws_route53_record.preview : r.name]) == toset(["*.preview.bottomuplabs.ai"])
    )
    error_message = "Previews are served only at *.preview.bottomuplabs.ai."
  }

  assert {
    condition = anytrue([
      for i in aws_cloudfront_response_headers_policy.preview.custom_headers_config[0].items :
      i.header == "X-Robots-Tag" && i.value == "noindex, nofollow"
    ])
    error_message = "Every preview response must say noindex."
  }

  assert {
    condition = (
      github_actions_variable.preview_bucket.repository == "site" &&
      github_actions_variable.preview_bucket.variable_name == "PREVIEW_BUCKET" &&
      github_actions_variable.preview_distribution_id.variable_name == "PREVIEW_DISTRIBUTION_ID" &&
      github_actions_variable.preview_deploy_role.variable_name == "PREVIEW_DEPLOY_ROLE"
    )
    error_message = "The site repo gets PREVIEW_BUCKET, PREVIEW_DISTRIBUTION_ID and PREVIEW_DEPLOY_ROLE."
  }
}

run "build_sites" {
  command = plan

  override_data {
    target = data.aws_route53_zone.build
    values = { zone_id = "Z05771993PCEFB6U1GKLW", name = "bitterbridge.net" }
  }

  override_resource {
    target          = aws_s3_bucket.build
    override_during = plan
    values = {
      arn                         = "arn:aws:s3:::build.bitterbridge.net"
      bucket                      = "build.bitterbridge.net"
      bucket_regional_domain_name = "build.bitterbridge.net.s3.us-east-1.amazonaws.com"
    }
  }

  override_resource {
    target          = aws_s3_bucket.apps
    override_during = plan
    values = {
      arn    = "arn:aws:s3:::apps.build.bitterbridge.net"
      bucket = "apps.build.bitterbridge.net"
    }
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.builds_deploy.assume_role_policy).Statement).Condition ==
      {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:BottomUpAI@345462692/builds@1504658334:ref:refs/heads/main"
        }
      }
    )
    error_message = "The builds deploy role must trust exactly BottomUpAI/builds main, by exact match."
  }

  assert {
    condition = toset([
      for s in jsondecode(aws_iam_role_policy.builds_deploy.policy).Statement : jsonencode([sort(s.Action), s.Resource])
      ]) == toset([
      jsonencode([["s3:ListBucket"], "arn:aws:s3:::build.bitterbridge.net"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::build.bitterbridge.net/*"]),
      jsonencode([["s3:DeleteObject", "s3:PutObject"], "arn:aws:s3:::apps.build.bitterbridge.net/registry/*"]),
      jsonencode([["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], "arn:aws:cloudfront::123456789012:distribution/E000000000009"]),
    ])
    error_message = "The builds role may only write the build bucket and the apps registry, and invalidate the build distribution."
  }

  assert {
    condition     = alltrue([for r in aws_route53_record.build : r.zone_id == "Z05771993PCEFB6U1GKLW"])
    error_message = "Build records go in the bitterbridge.net zone, never bottomuplabs.ai."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.build.aliases == toset(["*.build.bitterbridge.net"]) &&
      aws_acm_certificate.build.domain_name == "*.build.bitterbridge.net" &&
      toset([for r in aws_route53_record.build : r.name]) == toset(["*.build.bitterbridge.net"])
    )
    error_message = "Builds are served only at *.build.bitterbridge.net."
  }

  assert {
    condition = anytrue([
      for i in aws_cloudfront_response_headers_policy.build.custom_headers_config[0].items :
      i.header == "X-Robots-Tag" && i.value == "noindex, nofollow"
    ])
    error_message = "Every build response must say noindex."
  }

  assert {
    condition = strcontains(
      aws_cloudfront_response_headers_policy.build.security_headers_config[0].content_security_policy[0].content_security_policy,
      "form-action 'none'"
    )
    error_message = "Build sites may not post forms anywhere."
  }

  assert {
    condition = (
      github_actions_variable.build_bucket.repository == "builds" &&
      github_actions_variable.build_bucket.variable_name == "BUILD_BUCKET" &&
      github_actions_variable.build_distribution_id.variable_name == "BUILD_DISTRIBUTION_ID" &&
      github_actions_variable.build_deploy_role.variable_name == "BUILD_DEPLOY_ROLE"
    )
    error_message = "The builds repo gets BUILD_BUCKET, BUILD_DISTRIBUTION_ID and BUILD_DEPLOY_ROLE."
  }
}

run "live_feed_writer" {
  command = plan

  assert {
    condition = (
      length(jsondecode(aws_iam_user_policy.live_feed_writer.policy).Statement) == 1 &&
      one(jsondecode(aws_iam_user_policy.live_feed_writer.policy).Statement).Effect == "Allow" &&
      jsonencode(one(jsondecode(aws_iam_user_policy.live_feed_writer.policy).Statement).Action) == jsonencode(["s3:PutObject"])
    )
    error_message = "live_feed_writer_policy_is_put_only: the policy must be one Allow statement with only s3:PutObject."
  }

  assert {
    condition     = one(jsondecode(aws_iam_user_policy.live_feed_writer.policy).Statement).Resource == "arn:aws:s3:::bottomuplabs.ai/live/v1/*"
    error_message = "live_feed_writer_resource_is_live_v1: the writer may only put under live/v1/ in the apex bucket."
  }
}

run "apps_platform" {
  command = plan

  override_data {
    target = data.aws_route53_zone.build
    values = { zone_id = "Z05771993PCEFB6U1GKLW", name = "bitterbridge.net" }
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }

  override_resource {
    target          = aws_s3_bucket.build
    override_during = plan
    values = {
      arn                         = "arn:aws:s3:::build.bitterbridge.net"
      bucket                      = "build.bitterbridge.net"
      bucket_regional_domain_name = "build.bitterbridge.net.s3.us-east-1.amazonaws.com"
    }
  }

  override_resource {
    target          = aws_s3_bucket.apps
    override_during = plan
    values = {
      arn    = "arn:aws:s3:::apps.build.bitterbridge.net"
      bucket = "apps.build.bitterbridge.net"
    }
  }

  override_resource {
    target          = aws_dynamodb_table.apps_platform
    override_during = plan
    values = {
      arn = "arn:aws:dynamodb:us-east-1:123456789012:table/apps-platform"
    }
  }

  override_resource {
    target          = aws_lambda_function.apps_platform
    override_during = plan
    values = {
      arn = "arn:aws:lambda:us-east-1:123456789012:function:apps-platform"
    }
  }

  override_resource {
    target          = aws_cloudwatch_log_group.apps_platform
    override_during = plan
    values = {
      arn = "arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/apps-platform"
    }
  }

  # Decision 2: one strict CSP for every build.
  assert {
    condition = (
      aws_cloudfront_response_headers_policy.build.security_headers_config[0].content_security_policy[0].content_security_policy ==
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'" &&
      strcontains(aws_cloudfront_response_headers_policy.build.security_headers_config[0].content_security_policy[0].content_security_policy, "default-src 'self'") &&
      strcontains(aws_cloudfront_response_headers_policy.build.security_headers_config[0].content_security_policy[0].content_security_policy, "connect-src 'self'") &&
      strcontains(aws_cloudfront_response_headers_policy.build.security_headers_config[0].content_security_policy[0].content_security_policy, "frame-ancestors 'none'") &&
      strcontains(aws_cloudfront_response_headers_policy.build.security_headers_config[0].content_security_policy[0].content_security_policy, "form-action 'none'")
    )
    error_message = "default behavior CSP is the strict policy"
  }

  assert {
    condition = (
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    )
    error_message = "platform behavior is never cached"
  }

  assert {
    condition = (
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).target_origin_id == "apps-platform" &&
      toset(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).allowed_methods) ==
      toset(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]) &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).viewer_protocol_policy == "https-only"
    )
    error_message = "/_platform/* goes to the apps-platform origin, all methods, HTTPS only"
  }

  assert {
    condition = (
      one(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).function_association).event_type == "viewer-request" &&
      aws_cloudfront_function.build_platform_request.code == file("build/platform_request.js") &&
      aws_cloudfront_function.build_platform_request.runtime == "cloudfront-js-2.0"
    )
    error_message = "platform_request.js runs on every /_platform/* viewer request"
  }

  assert {
    condition = (
      one([for o in aws_cloudfront_distribution.build.origin : o if o.origin_id == "apps-platform"]).custom_origin_config[0].origin_protocol_policy == "https-only" &&
      toset([for h in one([for o in aws_cloudfront_distribution.build.origin : o if o.origin_id == "apps-platform"]).custom_header : h.name]) == toset(["X-Origin-Verify"]) &&
      random_password.apps_origin_secret.length == 48 &&
      random_password.apps_ref_secret.length == 48
    )
    error_message = "the platform origin is HTTPS only and carries the X-Origin-Verify secret"
  }

  assert {
    condition     = one([for o in aws_cloudfront_distribution.build.origin : o if o.origin_id == "apps-platform"]).custom_origin_config[0].origin_read_timeout == 60
    error_message = "CloudFront waits 60 s for the platform, past the login callback's 50 s deadline"
  }

  assert {
    condition = (
      aws_cloudfront_origin_request_policy.build_platform.headers_config[0].header_behavior == "whitelist" &&
      toset(aws_cloudfront_origin_request_policy.build_platform.headers_config[0].headers[0].items) ==
      toset(["Origin", "X-Platform", "Content-Type", "x-akmon-app", "CloudFront-Viewer-Address"]) &&
      aws_cloudfront_origin_request_policy.build_platform.cookies_config[0].cookie_behavior == "whitelist" &&
      toset(aws_cloudfront_origin_request_policy.build_platform.cookies_config[0].cookies[0].items) == toset(["__Host-akmon_session", "__Host-akmon_login"]) &&
      aws_cloudfront_origin_request_policy.build_platform.query_strings_config[0].query_string_behavior == "all"
    )
    error_message = "the platform gets only the headers and cookies it needs (session and pre-login)"
  }

  assert {
    condition = (
      toset(aws_cloudfront_origin_request_policy.build_interview.headers_config[0].headers[0].items) ==
      toset(["Origin", "Content-Type", "x-akmon-app", "CloudFront-Viewer-Address", "X-Iv-Ts", "X-Iv-Nonce", "X-Iv-Sig", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest"]) &&
      toset(aws_cloudfront_origin_request_policy.build_interview.cookies_config[0].cookies[0].items) == toset(["__Host-akmon_session", "__Host-akmon_login", "__Host-iv_ret"])
    )
    error_message = "the interview page gets its own headers and cookies"
  }

  # CloudFront refuses these only at apply, half way through (it did, Dec 30, 2026); a plan does not know.
  assert {
    condition = (
      length(aws_cloudfront_origin_request_policy.build_platform.headers_config[0].headers[0].items) <= 10 &&
      length(aws_cloudfront_origin_request_policy.build_interview.headers_config[0].headers[0].items) <= 10 &&
      length(aws_cloudfront_origin_request_policy.build_platform.comment) <= 128 &&
      length(aws_cloudfront_origin_request_policy.build_interview.comment) <= 128 &&
      length(aws_cloudfront_response_headers_policy.build_interview.comment) <= 128
    )
    error_message = "CloudFront: at most ten headers in an origin request policy, and 128 characters in a policy's comment"
  }

  assert {
    condition = (
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/interview/*"]).target_origin_id == "apps-platform" &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/interview/*"]).cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/interview/*"]).viewer_protocol_policy == "https-only" &&
      one(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/interview/*"]).function_association).event_type == "viewer-request" &&
      length(aws_cloudfront_response_headers_policy.build_interview.security_headers_config[0].content_security_policy) == 0 &&
      length(aws_cloudfront_response_headers_policy.build_interview.security_headers_config[0].strict_transport_security) == 1 &&
      anytrue([
        for i in aws_cloudfront_response_headers_policy.build_interview.custom_headers_config[0].items :
        i.header == "Cache-Control" && i.value == "no-store" && i.override
      ])
    )
    error_message = "the interview page has the platform's origin, no caching, no CSP of its own to override the page's, and no-store"
  }

  # Pictures: the browser may keep them (the origin sends private, a week); every other platform answer stays no-store.
  assert {
    condition = (
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/media/*"]).target_origin_id == "apps-platform" &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/media/*"]).cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" &&
      toset(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/media/*"]).allowed_methods) == toset(["GET", "HEAD"]) &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/media/*"]).viewer_protocol_policy == "https-only" &&
      anytrue([
        for i in aws_cloudfront_response_headers_policy.build_platform_media.custom_headers_config[0].items :
        i.header == "Cache-Control" && i.value == "no-store" && !i.override
      ]) &&
      anytrue([
        for i in aws_cloudfront_response_headers_policy.build_platform.custom_headers_config[0].items :
        i.header == "Cache-Control" && i.value == "no-store" && i.override
      ]) &&
      length(aws_cloudfront_response_headers_policy.build_platform_media.comment) <= 128
    )
    error_message = "pictures keep the origin's Cache-Control (no-store only when it sends none), with the platform's origin, methods and no edge cache; the rest of /_platform/* is still forced no-store"
  }

  assert {
    condition = (
      [for i, b in aws_cloudfront_distribution.build.ordered_cache_behavior : b.path_pattern if b.path_pattern == "/_platform/v1/media/*" || b.path_pattern == "/_platform/*"] == ["/_platform/v1/media/*", "/_platform/*"]
    )
    error_message = "the media behavior comes before /_platform/* (the first match wins)"
  }

  assert {
    condition = (
      [for i, b in aws_cloudfront_distribution.build.ordered_cache_behavior : b.path_pattern if b.path_pattern == "/_platform/v1/interview/*" || b.path_pattern == "/_platform/*"] == ["/_platform/v1/interview/*", "/_platform/*"]
    )
    error_message = "the interview behavior comes before /_platform/* (the first match wins)"
  }

  assert {
    condition = (
      anytrue([
        for i in aws_cloudfront_response_headers_policy.build_platform.custom_headers_config[0].items :
        i.header == "Cache-Control" && i.value == "no-store" && i.override
      ]) &&
      anytrue([
        for i in aws_cloudfront_response_headers_policy.build_platform.custom_headers_config[0].items :
        i.header == "X-Robots-Tag" && i.value == "noindex, nofollow"
      ]) &&
      aws_cloudfront_response_headers_policy.build_platform.security_headers_config[0].content_security_policy[0].content_security_policy == "default-src 'none'; frame-ancestors 'none'" &&
      length(aws_cloudfront_response_headers_policy.build_platform.security_headers_config[0].content_type_options) == 1 &&
      length(aws_cloudfront_response_headers_policy.build_platform.security_headers_config[0].strict_transport_security) == 1 &&
      aws_cloudfront_response_headers_policy.build_platform.name == "build-bitterbridge-net-platform"
    )
    error_message = "platform behavior has no-store and default-src none"
  }

  assert {
    condition = (
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_platform.policy).Statement :
        [for r in flatten([s.Resource]) : r if startswith(r, "arn:aws:ssm")]
        ])) == toset([
        "arn:aws:ssm:us-east-1:123456789012:parameter/apps/*",
        "arn:aws:ssm:us-east-1:123456789012:parameter/apps/keys/*",
      ]) &&
      alltrue([
        for s in jsondecode(aws_iam_role_policy.apps_platform.policy).Statement :
        flatten([s.Resource]) == ["arn:aws:ssm:us-east-1:123456789012:parameter/apps/keys/*"]
        if contains(flatten([s.Action]), "ssm:PutParameter")
      ]) &&
      length([
        for s in jsondecode(aws_iam_role_policy.apps_platform.policy).Statement : s
        if contains(flatten([s.Action]), "ssm:PutParameter")
      ]) == 1 &&
      alltrue([
        for s in jsondecode(aws_iam_role_policy.apps_platform.policy).Statement :
        s.Effect == "Allow" && !anytrue([for a in flatten([s.Action]) : strcontains(a, "*")])
      ])
    )
    error_message = "platform role reads only /apps/* and writes only /apps/keys/*"
  }

  assert {
    condition = (
      contains(flatten([
        for s in jsondecode(aws_iam_role_policy.builds_deploy.policy).Statement : flatten([s.Resource])
      ]), "arn:aws:s3:::apps.build.bitterbridge.net/registry/*") &&
      toset([
        for r in flatten([for s in jsondecode(aws_iam_role_policy.builds_deploy.policy).Statement : flatten([s.Resource])]) :
        r if strcontains(r, "apps.build.bitterbridge.net")
      ]) == toset(["arn:aws:s3:::apps.build.bitterbridge.net/registry/*"]) &&
      github_actions_variable.apps_bucket.repository == "builds" &&
      github_actions_variable.apps_bucket.variable_name == "APPS_BUCKET"
    )
    error_message = "deploy role writes only registry/*"
  }

  assert {
    condition = (
      aws_dynamodb_table.apps_platform.name == "apps-platform" &&
      aws_dynamodb_table.apps_platform.billing_mode == "PAY_PER_REQUEST" &&
      aws_dynamodb_table.apps_platform.hash_key == "pk" &&
      aws_dynamodb_table.apps_platform.range_key == "sk" &&
      aws_dynamodb_table.apps_platform.ttl[0].attribute_name == "expires_at" &&
      aws_dynamodb_table.apps_platform.ttl[0].enabled
    )
    error_message = "table expires items by expires_at"
  }

  assert {
    condition = (
      aws_lambda_function.apps_platform.reserved_concurrent_executions == 25 &&
      aws_cloudwatch_log_group.apps_platform.retention_in_days == 30 &&
      aws_cloudwatch_log_group.apps_platform.name == "/aws/lambda/apps-platform"
    )
    error_message = "concurrency capped, logs kept 30 days"
  }

  assert {
    condition = (
      aws_lambda_function.apps_platform.runtime == "nodejs22.x" &&
      tolist(aws_lambda_function.apps_platform.architectures) == tolist(["arm64"]) &&
      aws_lambda_function.apps_platform.memory_size == 512 &&
      aws_lambda_function.apps_platform.timeout == 300 &&
      aws_lambda_function_url.apps_platform.authorization_type == "NONE" &&
      aws_lambda_function.apps_platform.environment[0].variables.DOMAIN == "build.bitterbridge.net" &&
      aws_lambda_function.apps_platform.environment[0].variables.CONFIG_PARAM == "/apps/config" &&
      aws_lambda_function.apps_platform.environment[0].variables.KEYS_PREFIX == "/apps/keys/" &&
      aws_lambda_function.apps_platform.environment[0].variables.IMAGE_MODEL == "gpt-image-2.6-flare" &&
      aws_lambda_function.apps_platform.environment[0].variables.IMAGE_QUALITY == "medium"
    )
    error_message = "the platform Lambda has the planned shape and settings"
  }

  assert {
    condition = (
      aws_s3_bucket.apps.bucket == "apps.build.bitterbridge.net" &&
      aws_s3_bucket_public_access_block.apps.block_public_acls &&
      aws_s3_bucket_public_access_block.apps.block_public_policy &&
      aws_s3_bucket_public_access_block.apps.ignore_public_acls &&
      aws_s3_bucket_public_access_block.apps.restrict_public_buckets &&
      length(aws_s3_bucket_lifecycle_configuration.apps.rule) == 1 &&
      alltrue([
        for r in aws_s3_bucket_lifecycle_configuration.apps.rule :
        r.id == "abort-stale-uploads" && r.abort_incomplete_multipart_upload[0].days_after_initiation == 1 && length(r.expiration) == 0 && length(r.noncurrent_version_expiration) == 0
      ])
    )
    error_message = "the media bucket is private, and nothing in it expires: its one lifecycle rule only aborts unfinished uploads"
  }

  assert {
    condition = (
      local.apps_ceilings == { month_usd = 100, app_month_usd = 100, player_day_usd = 5, images_per_player_day = 100, texts_per_player_day = 200 } &&
      aws_ssm_parameter.apps_config.type == "SecureString" &&
      aws_ssm_parameter.apps_origin_secret.type == "SecureString" &&
      aws_ssm_parameter.apps_ref_secret.type == "SecureString" &&
      jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).ceilings.player_day_usd == 5
    )
    error_message = "secrets are SecureStrings and the config carries the ceilings"
  }
}

run "apps_platform_secrets_and_invoke" {
  command = plan

  # The OpenAI key is never in state: no resource or data source in this
  # repo manages or reads /apps/openai-api-key. Its name appears once, in a
  # local, and that local is used once, as the Lambda's OPENAI_KEY_PARAM.
  assert {
    condition = (
      sum([
        for f in setunion(fileset(".", "*.tf"), fileset(".", "modules/**/*.tf")) :
        length(regexall("openai-api-key", file(f)))
      ]) == 1 &&
      sum([
        for f in setunion(fileset(".", "*.tf"), fileset(".", "modules/**/*.tf")) :
        length(regexall("local\\.apps_openai_key_param", file(f)))
      ]) == 1 &&
      local.apps_openai_key_param == "/apps/openai-api-key" &&
      aws_lambda_function.apps_platform.environment[0].variables.OPENAI_KEY_PARAM == "/apps/openai-api-key"
    )
    error_message = "the OpenAI key is never managed or read by Terraform"
  }

  # A NONE-auth function URL needs these two grants, and no more. The second
  # is the line that stops any AWS account calling the Invoke API with a
  # made-up event (the worker path): it holds only for calls via the URL.
  assert {
    condition = (
      aws_lambda_permission.apps_platform_url.action == "lambda:InvokeFunctionUrl" &&
      aws_lambda_permission.apps_platform_url.principal == "*" &&
      aws_lambda_permission.apps_platform_url.function_url_auth_type == "NONE" &&
      aws_lambda_permission.apps_platform_url.function_name == "apps-platform" &&
      aws_lambda_permission.apps_platform_url_invoke.action == "lambda:InvokeFunction" &&
      aws_lambda_permission.apps_platform_url_invoke.principal == "*" &&
      aws_lambda_permission.apps_platform_url_invoke.invoked_via_function_url == true &&
      aws_lambda_permission.apps_platform_url_invoke.function_name == "apps-platform" &&
      aws_lambda_permission.apps_platform_url_invoke.source_arn == null &&
      aws_lambda_permission.apps_platform_url_invoke.qualifier == null
    )
    error_message = "the function URL may be invoked by anyone, but the function itself only via the URL"
  }
}

run "apps_config_over_ceiling" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = ["did:plc:abcdefghijklmnopqrstuvwx"]
          caps           = { ai_usd_per_app_month = 10, ai_usd_per_player_day = 6 }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_app_month_over_ceiling" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = ["did:plc:abcdefghijklmnopqrstuvwx"]
          caps           = { ai_usd_per_app_month = 100.01, ai_usd_per_player_day = 5 }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_refuses_a_misspelled_cap" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = ["did:plc:abcdefghijklmnopqrstuvwx"]
          caps           = { ai_usd_per_app_mnth = 5 }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_bad_did" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = ["did:plc:NOT-A-DID"]
          caps           = { ai_usd_per_app_month = 10, ai_usd_per_player_day = 1 }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

# The validations must still accept a real-shaped config: caps at the
# ceilings, caps left out, did:plc and did:web, an empty allowlist.
run "apps_config_valid" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = ["did:plc:abcdefghijklmnopqrstuvwx", "did:web:example.com"]
          caps           = { ai_usd_per_app_month = 100, ai_usd_per_player_day = 5 }
        }
        box-breathing = {
          enabled        = false
          allowlist_dids = []
        }
      }
    })
  }

  assert {
    condition     = jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).apps["night-shift"].caps.ai_usd_per_player_day == 5
    error_message = "a valid config reaches SSM as written"
  }
}

# An app's audience: Nathan's config only. Valid shapes pass; the rest fail the plan, not the Lambda.
run "apps_config_audience_valid" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = ["did:plc:abcdefghijklmnopqrstuvwx"]
          audience = {
            lists         = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kabc"]
            starter_packs = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.starterpack/3kdef"]
            mutuals_of    = ["did:plc:abcdefghijklmnopqrstuvwx"]
            block_lists   = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kblock"]
            owner_did     = "did:plc:abcdefghijklmnopqrstuvwx"
            deny_dids     = ["did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"]
            max_add       = 25
          }
        }
      }
    })
  }

  assert {
    condition     = jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).apps["night-shift"].audience.max_add == 25
    error_message = "an audience reaches SSM as written"
  }
}

run "apps_config_audience_block_list_not_owners" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience = {
            lists       = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kabc"]
            block_lists = ["at://did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/app.bsky.graph.list/3kblock"]
            owner_did   = "did:plc:abcdefghijklmnopqrstuvwx"
          }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_block_list_without_owner" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience = {
            lists       = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kabc"]
            block_lists = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kblock"]
          }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_unknown_key" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience       = { lists = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kabc"], everyone = true }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_pack_in_lists" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience       = { lists = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.starterpack/3kdef"] }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_empty" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps             = { night-shift = { enabled = true, allowlist_dids = [], audience = {} } }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_max_add_too_big" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience       = { mutuals_of = ["did:plc:abcdefghijklmnopqrstuvwx"], max_add = 501 }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_duplicate_and_map_refused" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience       = { lists = ["at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kabc", "at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.graph.list/3kabc"] }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_map_instead_of_list" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience       = { deny_dids = { a = "did:plc:abcdefghijklmnopqrstuvwx" } }
        }
      }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_audience_did_web_port" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = []
          audience       = { deny_dids = ["did:web:example.com%3A8443"] }
        }
      }
    })
  }

  assert {
    condition     = length(jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).apps["night-shift"].audience.deny_dids) == 1
    error_message = "a did:web with a port is a valid DID in an audience"
  }
}

run "apps_config_at_the_4000_byte_limit" {
  command = plan

  variables {
    # About 3,300 bytes of DIDs plus the ceilings: under the limit.
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = [for i in range(80) : "did:plc:${substr("abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwxyz", i % 8, 24)}"]
        }
      }
    })
  }

  assert {
    condition     = length(jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).apps["night-shift"].allowlist_dids) == 80
    error_message = "a config under 4000 bytes is accepted"
  }
}

run "apps_config_over_4000_bytes" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps = {
        night-shift = {
          enabled        = true
          allowlist_dids = [for i in range(110) : "did:plc:${substr("abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwxyz", i % 8, 24)}"]
        }
      }
    })
  }

  expect_failures = [aws_ssm_parameter.apps_config]
}

run "apps_audience_refresh_schedule" {
  command = plan

  assert {
    condition = (
      aws_cloudwatch_event_rule.apps_audience.schedule_expression == "rate(1 hour)" &&
      jsondecode(aws_cloudwatch_event_target.apps_audience.input) == { audience_refresh = {} } &&
      aws_lambda_permission.apps_audience_events.principal == "events.amazonaws.com" &&
      aws_cloudwatch_metric_alarm.apps_audience_held.threshold == 1 &&
      aws_cloudwatch_metric_alarm.apps_audience_failed.datapoints_to_alarm == 3 &&
      length(aws_cloudwatch_metric_alarm.apps_audience_held.alarm_actions) == 0 &&
      # The Lambda's log lines are text, so the filters are quoted terms (a JSON pattern would never match).
      aws_cloudwatch_log_metric_filter.apps_audience_held.pattern == "\"audience_held\"" &&
      aws_cloudwatch_log_metric_filter.apps_audience_failed.pattern == "\"audience_failed\"" &&
      aws_cloudwatch_log_metric_filter.apps_audience_ok.pattern == "\"audience_ok\"" &&
      aws_cloudwatch_metric_alarm.apps_audience_stale.treat_missing_data == "breaching"
    )
    error_message = "the audience refresh is hourly, calls the function with only the refresh event, and its alarms exist (no topic by default)"
  }
}

run "apps_config_bad_name" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = false
      apps             = { "Night_Shift" = { enabled = true, allowlist_dids = [] } }
    })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_not_json" {
  command = plan

  variables {
    apps_config = "platform_enabled = false"
  }

  expect_failures = [var.apps_config]
}

# --- Live data (apps_data.tf) ---------------------------------------------------

run "apps_data" {
  command = plan

  override_data {
    target = data.aws_route53_zone.build
    values = { zone_id = "Z05771993PCEFB6U1GKLW", name = "bitterbridge.net" }
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }

  override_resource {
    target          = aws_s3_bucket.build
    override_during = plan
    values = {
      arn                         = "arn:aws:s3:::build.bitterbridge.net"
      bucket                      = "build.bitterbridge.net"
      bucket_regional_domain_name = "build.bitterbridge.net.s3.us-east-1.amazonaws.com"
    }
  }

  override_resource {
    target          = aws_s3_bucket.apps
    override_during = plan
    values = {
      arn    = "arn:aws:s3:::apps.build.bitterbridge.net"
      bucket = "apps.build.bitterbridge.net"
    }
  }

  override_resource {
    target          = aws_dynamodb_table.apps_platform
    override_during = plan
    values = {
      arn = "arn:aws:dynamodb:us-east-1:123456789012:table/apps-platform"
    }
  }

  override_resource {
    target          = aws_lambda_function.apps_platform
    override_during = plan
    values = {
      arn = "arn:aws:lambda:us-east-1:123456789012:function:apps-platform"
    }
  }

  override_resource {
    target          = aws_cloudwatch_log_group.apps_platform
    override_during = plan
    values = {
      arn = "arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/apps-platform"
    }
  }

  override_resource {
    target          = aws_dynamodb_table.apps_data_cache
    override_during = plan
    values = {
      arn = "arn:aws:dynamodb:us-east-1:123456789012:table/apps-data-cache"
    }
  }

  override_resource {
    target          = aws_lambda_function.apps_data_fetcher
    override_during = plan
    values = {
      arn = "arn:aws:lambda:us-east-1:123456789012:function:apps-data-fetcher"
    }
  }

  override_resource {
    target          = aws_lambda_function.apps_data_gate
    override_during = plan
    values = {
      arn = "arn:aws:lambda:us-east-1:123456789012:function:apps-data-gate"
    }
  }

  override_resource {
    target          = aws_cloudwatch_log_group.apps_data_gate
    override_during = plan
    values = {
      arn = "arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/apps-data-gate"
    }
  }

  override_resource {
    target          = aws_cloudwatch_log_group.apps_data_fetcher
    override_during = plan
    values = {
      arn = "arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/apps-data-fetcher"
    }
  }

  override_resource {
    target          = aws_lambda_function_url.apps_data_gate
    override_during = plan
    values = {
      function_url = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws/"
    }
  }

  assert {
    condition = (
      aws_dynamodb_table.apps_data_cache.name == "apps-data-cache" &&
      aws_dynamodb_table.apps_data_cache.billing_mode == "PAY_PER_REQUEST" &&
      aws_dynamodb_table.apps_data_cache.hash_key == "pk" &&
      aws_dynamodb_table.apps_data_cache.range_key == "sk" &&
      aws_dynamodb_table.apps_data_cache.ttl[0].attribute_name == "expires_at" &&
      aws_dynamodb_table.apps_data_cache.ttl[0].enabled &&
      aws_dynamodb_table.apps_data_cache.point_in_time_recovery[0].enabled == false &&
      toset([for a in aws_dynamodb_table.apps_data_cache.attribute : "${a.name}:${a.type}"]) == toset(["pk:S", "sk:S"])
    )
    error_message = "the cache table is on-demand, pk/sk strings, TTL on expires_at, no point-in-time recovery"
  }

  assert {
    condition = (
      aws_lambda_function.apps_data_gate.runtime == "nodejs22.x" &&
      aws_lambda_function.apps_data_fetcher.runtime == "nodejs22.x" &&
      tolist(aws_lambda_function.apps_data_gate.architectures) == tolist(["arm64"]) &&
      tolist(aws_lambda_function.apps_data_fetcher.architectures) == tolist(["arm64"]) &&
      aws_lambda_function.apps_data_gate.handler == "index.handler" &&
      aws_lambda_function.apps_data_fetcher.handler == "index.handler" &&
      aws_lambda_function.apps_data_gate.memory_size == 128 &&
      aws_lambda_function.apps_data_gate.timeout == 5 &&
      aws_lambda_function.apps_data_fetcher.memory_size == 256 &&
      aws_lambda_function.apps_data_fetcher.timeout == 10
    )
    error_message = "gate 128 MB / 5 s, fetcher 256 MB / 10 s, nodejs22.x on arm64"
  }

  assert {
    condition = (
      aws_lambda_function.apps_data_gate.reserved_concurrent_executions == 10 &&
      aws_lambda_function.apps_data_fetcher.reserved_concurrent_executions == 3 &&
      aws_lambda_function.apps_platform.reserved_concurrent_executions == 25
    )
    error_message = "reserved concurrency: gate 10, fetcher 3 (25 for apps-platform, unchanged: 38 in all, the runbook checks the account limit)"
  }

  assert {
    condition = (
      aws_lambda_function.apps_data_gate.environment[0].variables == tomap({
        TABLE               = "apps-data-cache"
        BUCKET              = "apps.build.bitterbridge.net"
        CONFIG_PARAM        = "/apps/config"
        ORIGIN_SECRET_PARAM = "/apps/origin-secret"
        FETCHER_FUNCTION    = "apps-data-fetcher"
      }) &&
      aws_lambda_function.apps_data_fetcher.environment[0].variables == tomap({ TABLE = "apps-data-cache" })
    )
    error_message = "the gate and the fetcher get exactly their environment (the fetcher only the table)"
  }

  assert {
    condition = (
      aws_cloudwatch_log_group.apps_data_gate.retention_in_days == 30 &&
      aws_cloudwatch_log_group.apps_data_fetcher.retention_in_days == 30 &&
      aws_cloudwatch_log_group.apps_data_gate.name == "/aws/lambda/apps-data-gate" &&
      aws_cloudwatch_log_group.apps_data_fetcher.name == "/aws/lambda/apps-data-fetcher"
    )
    error_message = "log groups keep 30 days"
  }

  assert {
    condition = (
      aws_lambda_function_url.apps_data_gate.authorization_type == "NONE" &&
      aws_lambda_permission.apps_data_gate_url.action == "lambda:InvokeFunctionUrl" &&
      aws_lambda_permission.apps_data_gate_url.principal == "*" &&
      aws_lambda_permission.apps_data_gate_url.function_url_auth_type == "NONE" &&
      aws_lambda_permission.apps_data_gate_url.function_name == "apps-data-gate" &&
      aws_lambda_permission.apps_data_gate_url_invoke.action == "lambda:InvokeFunction" &&
      aws_lambda_permission.apps_data_gate_url_invoke.principal == "*" &&
      aws_lambda_permission.apps_data_gate_url_invoke.invoked_via_function_url == true &&
      aws_lambda_permission.apps_data_gate_url_invoke.function_name == "apps-data-gate"
    )
    error_message = "the gate's URL is NONE auth with the same permission pair as apps-platform"
  }

  # The gate: exactly these actions, no wildcard action, no wildcard resource except the key pattern kms already uses in apps.tf.
  assert {
    condition = (
      toset(flatten([for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement : s.Action])) == toset([
        "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:ConditionCheckItem",
        "s3:GetObject", "ssm:GetParameter", "kms:Decrypt", "lambda:InvokeFunction", "logs:CreateLogStream", "logs:PutLogEvents",
      ]) &&
      alltrue([for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement : s.Effect == "Allow" && !anytrue([for a in flatten([s.Action]) : strcontains(a, "*")])]) &&
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement :
        flatten([s.Resource]) if contains(flatten([s.Action]), "dynamodb:GetItem")
      ])) == toset(["arn:aws:dynamodb:us-east-1:123456789012:table/apps-data-cache"]) &&
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement :
        flatten([s.Resource]) if contains(flatten([s.Action]), "ssm:GetParameter")
      ])) == toset(["arn:aws:ssm:us-east-1:123456789012:parameter/apps/config", "arn:aws:ssm:us-east-1:123456789012:parameter/apps/origin-secret"]) &&
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement :
        flatten([s.Resource]) if contains(flatten([s.Action]), "s3:GetObject")
      ])) == toset(["arn:aws:s3:::apps.build.bitterbridge.net/registry/*"]) &&
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement :
        flatten([s.Resource]) if contains(flatten([s.Action]), "lambda:InvokeFunction")
      ])) == toset(["arn:aws:lambda:us-east-1:123456789012:function:apps-data-fetcher"]) &&
      # The only resource with a * is the kms key pattern, and it is limited to SSM.
      toset([
        for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement :
        s.Sid if anytrue([for r in flatten([s.Resource]) : strcontains(r, "*")])
      ]) == toset(["Registry", "SecureStrings", "Logs"]) &&
      one([for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement : s if s.Sid == "SecureStrings"]).Condition.StringEquals["kms:ViaService"] == "ssm.us-east-1.amazonaws.com" &&
      flatten([one([for s in jsondecode(aws_iam_role_policy.apps_data_gate.policy).Statement : s if s.Sid == "SecureStrings"]).Action]) == ["kms:Decrypt"]
    )
    error_message = "the gate role has exactly the contract's actions on exactly its resources"
  }

  # The fetcher: the table and its logs, nothing else. The one delete is the lock free, only on "data#lock" items.
  assert {
    condition = (
      toset(flatten([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s.Action])) == toset([
        "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query", "dynamodb:ConditionCheckItem",
        "dynamodb:DeleteItem", "logs:CreateLogStream", "logs:PutLogEvents",
      ]) &&
      !anytrue([
        for a in flatten([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s.Action]) :
        anytrue([for p in ["ssm:", "s3:", "kms:", "lambda:", "secretsmanager:", "*"] : strcontains(a, p)])
      ]) &&
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement :
        flatten([s.Resource]) if contains(flatten([s.Action]), "dynamodb:GetItem")
      ])) == toset(["arn:aws:dynamodb:us-east-1:123456789012:table/apps-data-cache"]) &&
      alltrue([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s.Effect == "Allow"])
    )
    error_message = "the fetcher role has the cache table and logs only: no ssm, s3, kms, invoke"
  }

  assert {
    condition = (
      # DeleteItem appears in exactly one statement, alone, on the table, with the leading-key condition.
      length([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s if contains(flatten([s.Action]), "dynamodb:DeleteItem")]) == 1 &&
      flatten([one([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s if contains(flatten([s.Action]), "dynamodb:DeleteItem")]).Action]) == ["dynamodb:DeleteItem"] &&
      one([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s if contains(flatten([s.Action]), "dynamodb:DeleteItem")]).Resource == "arn:aws:dynamodb:us-east-1:123456789012:table/apps-data-cache" &&
      one([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s if contains(flatten([s.Action]), "dynamodb:DeleteItem")]).Condition == {
        "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["data#lock"] }
      } &&
      # Every other statement has no condition.
      alltrue([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : !can(s.Condition) if !contains(flatten([s.Action]), "dynamodb:DeleteItem")]) &&
      # No batch or table-level delete either.
      !anytrue([for a in flatten([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s.Action]) : contains(["dynamodb:BatchWriteItem", "dynamodb:DeleteTable", "dynamodb:TransactWriteItems"], a)])
    )
    error_message = "the fetcher may DeleteItem only on data#lock items (ForAllValues:StringEquals dynamodb:LeadingKeys), nothing else deletes"
  }

  assert {
    condition = (
      toset([for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement : s.Sid]) == toset(["Table", "FreeLock", "Logs"]) &&
      toset(flatten([
        for s in jsondecode(aws_iam_role_policy.apps_data_fetcher.policy).Statement :
        flatten([s.Resource]) if s.Sid == "Logs"
      ])) == toset(["arn:aws:logs:us-east-1:123456789012:log-group:/aws/lambda/apps-data-fetcher:*"])
    )
    error_message = "the fetcher may write only its own log group"
  }

  # Async invokes: no 6-hour queue, no retries (an emergency stop must not replay hours of refreshes).
  assert {
    condition = (
      aws_lambda_function_event_invoke_config.apps_data_fetcher.function_name == "apps-data-fetcher" &&
      aws_lambda_function_event_invoke_config.apps_data_fetcher.maximum_event_age_in_seconds == 60 &&
      aws_lambda_function_event_invoke_config.apps_data_fetcher.maximum_retry_attempts == 0
    )
    error_message = "the fetcher's async invoke config: events older than 60 s are dropped, no retries"
  }

  # The new behavior comes before /_platform/* (the first match wins, in config order).
  assert {
    condition = (
      [for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b.path_pattern] == ["/_platform/v1/data/*", "/_platform/v1/interview/*", "/_platform/v1/media/*", "/_platform/*"]
    )
    error_message = "/_platform/v1/data/* is ordered before /_platform/*"
  }

  assert {
    condition = (
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/data/*"]).target_origin_id == "apps-data" &&
      toset(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/data/*"]).allowed_methods) == toset(["GET", "HEAD"]) &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/data/*"]).viewer_protocol_policy == "https-only" &&
      one(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/v1/data/*"]).function_association).event_type == "viewer-request"
    )
    error_message = "the data behavior is GET/HEAD, HTTPS only, to apps-data, with the same viewer-request function"
  }

  assert {
    condition = (
      aws_cloudfront_cache_policy.build_data.min_ttl == 0 &&
      aws_cloudfront_cache_policy.build_data.default_ttl == 60 &&
      aws_cloudfront_cache_policy.build_data.max_ttl == 300 &&
      aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].enable_accept_encoding_gzip &&
      aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].enable_accept_encoding_brotli &&
      aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].cookies_config[0].cookie_behavior == "none" &&
      aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].headers_config[0].header_behavior == "whitelist" &&
      toset(aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].headers_config[0].headers[0].items) == toset(["x-akmon-app"])
    )
    error_message = "the cache policy: ttl 0/60/300, keyed on x-akmon-app, no cookies, gzip and brotli"
  }

  # Needs the seven source files (platform/data/sources/*.json): the union of their params.
  assert {
    condition = (
      aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].query_strings_config[0].query_string_behavior == "whitelist" &&
      toset(aws_cloudfront_cache_policy.build_data.parameters_in_cache_key_and_forwarded_to_origin[0].query_strings_config[0].query_strings[0].items) == toset(["window", "min", "station", "site"])
    )
    error_message = "the cache key's query names are the union of the sources' params: window, min, station, site"
  }

  assert {
    condition = (
      toset(aws_cloudfront_origin_request_policy.build_data.headers_config[0].headers[0].items) == toset(["x-akmon-app"]) &&
      aws_cloudfront_origin_request_policy.build_data.headers_config[0].header_behavior == "whitelist" &&
      aws_cloudfront_origin_request_policy.build_data.cookies_config[0].cookie_behavior == "none" &&
      aws_cloudfront_origin_request_policy.build_data.query_strings_config[0].query_string_behavior == "none"
    )
    error_message = "the origin request policy lists only x-akmon-app, never the viewer address (the keyed query names reach the origin through the cache policy)"
  }

  assert {
    condition = (
      aws_cloudfront_response_headers_policy.build_data.security_headers_config[0].content_security_policy[0].content_security_policy == "default-src 'none'; frame-ancestors 'none'" &&
      length(aws_cloudfront_response_headers_policy.build_data.security_headers_config[0].content_type_options) == 1 &&
      aws_cloudfront_response_headers_policy.build_data.security_headers_config[0].strict_transport_security[0].access_control_max_age_sec == 63072000 &&
      [for i in aws_cloudfront_response_headers_policy.build_data.custom_headers_config[0].items : lower(i.header)] == ["x-robots-tag"] &&
      !anytrue([for i in aws_cloudfront_response_headers_policy.build_data.custom_headers_config[0].items : lower(i.header) == "cache-control"])
    )
    error_message = "the data headers policy sets nosniff, HSTS, CSP none and noindex, and does not touch Cache-Control"
  }

  # Nothing that exists changed.
  assert {
    condition = (
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).target_origin_id == "apps-platform" &&
      one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" &&
      toset(one([for b in aws_cloudfront_distribution.build.ordered_cache_behavior : b if b.path_pattern == "/_platform/*"]).allowed_methods) == toset(["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]) &&
      aws_iam_role.apps_platform.name == "apps-platform" &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.apps_platform.policy).Statement : s.Sid])) == toset(["Table", "Media", "ListMedia", "Registry", "ReadParameters", "WriteAppKeys", "SecureStrings", "Worker", "Logs"]) &&
      aws_dynamodb_table.apps_platform.name == "apps-platform"
    )
    error_message = "the existing /_platform/* behavior, origin and apps-platform role are unchanged"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.alarm_name == "apps-data-gate-invocations" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.metric_name == "Invocations" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.dimensions == tomap({ FunctionName = "apps-data-gate" }) &&
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.period == 3600 &&
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.threshold == 50000 &&
      aws_cloudwatch_metric_alarm.apps_data_gate_invocations.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.alarm_name == "apps-data-fetch-invocations" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.namespace == "AppsData" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.metric_name == "DataFetchAttempts" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.period == 3600 &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.threshold == 360 &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_invocations.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.alarm_name == "apps-data-fetch-calls" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.namespace == "AWS/Lambda" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.metric_name == "Invocations" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.dimensions == tomap({ FunctionName = "apps-data-fetcher" }) &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.period == 3600 &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.threshold == 2400 &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_calls.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_log_metric_filter.apps_data_fetch_attempts.log_group_name == "/aws/lambda/apps-data-fetcher" &&
      aws_cloudwatch_log_metric_filter.apps_data_fetch_attempts.pattern == "?\"fetched\" ?\"failed\"" &&
      aws_cloudwatch_log_metric_filter.apps_data_fetch_attempts.metric_transformation[0].name == "DataFetchAttempts" &&
      aws_cloudwatch_log_metric_filter.apps_data_fetch_attempts.metric_transformation[0].namespace == "AppsData" &&
      aws_cloudwatch_log_metric_filter.apps_data_fetch_attempts.metric_transformation[0].value == "1" &&
      aws_cloudwatch_log_metric_filter.apps_data_lock_stuck.log_group_name == "/aws/lambda/apps-data-fetcher" &&
      aws_cloudwatch_log_metric_filter.apps_data_lock_stuck.pattern == "\"lock_not_freed\"" &&
      aws_cloudwatch_log_metric_filter.apps_data_lock_stuck.metric_transformation[0].name == "DataLockStuck" &&
      aws_cloudwatch_log_metric_filter.apps_data_lock_stuck.metric_transformation[0].namespace == "AppsData" &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.alarm_name == "apps-data-lock-stuck" &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.namespace == "AppsData" &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.metric_name == "DataLockStuck" &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.period == 300 &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.threshold == 1 &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.apps_data_lock_stuck.treat_missing_data == "notBreaching" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_throttles.alarm_name == "apps-data-fetch-throttles" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_throttles.metric_name == "Throttles" &&
      aws_cloudwatch_metric_alarm.apps_data_fetch_throttles.threshold == 1 &&
      aws_cloudwatch_metric_alarm.apps_data_gate_errors.alarm_name == "apps-data-gate-errors" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_errors.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_errors.dimensions == tomap({ FunctionName = "apps-data-gate" }) &&
      aws_cloudwatch_metric_alarm.apps_data_gate_errors.threshold == 5 &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.alarm_name == "apps-data-gate-5xx" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.namespace == "AWS/Lambda" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.metric_name == "Url5xxCount" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.dimensions == tomap({ FunctionName = "apps-data-gate" }) &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.period == 300 &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.threshold == 5 &&
      aws_cloudwatch_metric_alarm.apps_data_gate_5xx.comparison_operator == "GreaterThanOrEqualToThreshold"
    )
    error_message = "the seven data alarms, the two metric filters, and their thresholds"
  }

  assert {
    condition = alltrue([
      for a in [
        aws_cloudwatch_metric_alarm.apps_data_gate_invocations,
        aws_cloudwatch_metric_alarm.apps_data_fetch_invocations,
        aws_cloudwatch_metric_alarm.apps_data_fetch_calls,
        aws_cloudwatch_metric_alarm.apps_data_fetch_throttles,
        aws_cloudwatch_metric_alarm.apps_data_gate_errors,
        aws_cloudwatch_metric_alarm.apps_data_gate_5xx,
        aws_cloudwatch_metric_alarm.apps_data_lock_stuck,
      ] : a.treat_missing_data == "notBreaching" && length(a.alarm_actions) == 0
    ])
    error_message = "the data alarms treat missing data as fine and notify no one without a topic"
  }
}

run "apps_data_alarm_actions_use_the_topic" {
  command = plan

  variables {
    apps_alarm_topic_arn = "arn:aws:sns:us-east-1:123456789012:alarms"
  }

  assert {
    condition = alltrue([
      for a in [
        aws_cloudwatch_metric_alarm.apps_data_gate_invocations,
        aws_cloudwatch_metric_alarm.apps_data_fetch_invocations,
        aws_cloudwatch_metric_alarm.apps_data_fetch_calls,
        aws_cloudwatch_metric_alarm.apps_data_fetch_throttles,
        aws_cloudwatch_metric_alarm.apps_data_gate_errors,
        aws_cloudwatch_metric_alarm.apps_data_gate_5xx,
        aws_cloudwatch_metric_alarm.apps_data_lock_stuck,
      ] : a.alarm_actions == toset(["arn:aws:sns:us-east-1:123456789012:alarms"])
    ])
    error_message = "the data alarms notify the topic"
  }
}

# data_apps: optional, a list of distinct app names, at most 64 (platform/src/config.mjs).
run "apps_config_data_apps_valid" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps             = { aurora-desk = { enabled = true, allowlist_dids = [] } }
      data_apps        = ["aurora-desk", "box-breathing"]
    })
  }

  assert {
    condition     = jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).data_apps == ["aurora-desk", "box-breathing"]
    error_message = "data_apps reaches SSM as written"
  }
}

run "apps_config_data_apps_empty_valid" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = [] })
  }
}

run "apps_config_data_apps_64_valid" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = [for i in range(64) : "app-${format("%02d", i)}"] })
  }

  # 64 names are about 640 bytes: this must not be refused as too big for SSM either.
}

run "apps_config_data_apps_duplicate" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = ["aurora-desk", "aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_bad_name" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = ["Aurora_Desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_65_names" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = [for i in range(65) : "app-${format("%02d", i)}"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_not_a_list" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = "aurora-desk" })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_a_map" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = { aurora-desk = true } })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_a_non_string" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_apps = [7] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_entry_number" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_apps\":[12]}"
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_entry_bool" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_apps\":[true]}"
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_entry_null" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_apps\":[null]}"
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_entry_a_list" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_apps\":[[\"a\"]]}"
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_apps_entry_mixed" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_apps\":[\"aurora-desk\", 12]}"
  }

  expect_failures = [var.apps_config]
}

# data_registry (a JSON boolean) and data_deny (the same list rules as data_apps): plans/live-data-switch.md.
run "apps_config_data_registry_and_deny_valid" {
  command = plan

  variables {
    apps_config = jsonencode({
      platform_enabled = true
      apps             = { aurora-desk = { enabled = true, allowlist_dids = [] } }
      data_apps        = []
      data_registry    = true
      data_deny        = ["box-breathing"]
    })
  }

  assert {
    condition     = jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).data_registry == true && jsondecode(nonsensitive(aws_ssm_parameter.apps_config.value)).data_deny == ["box-breathing"]
    error_message = "data_registry and data_deny reach SSM as written"
  }
}

run "apps_config_data_registry_false_valid" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_registry = false, data_deny = [] })
  }
}

run "apps_config_data_deny_64_valid" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_deny = [for i in range(64) : "app-${format("%02d", i)}"] })
  }
}

run "apps_config_data_deny_65_names" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_deny = [for i in range(65) : "app-${format("%02d", i)}"] })
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_duplicate" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_deny = ["aurora-desk", "aurora-desk"] })
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_bad_name" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_deny = ["Aurora_Desk"] })
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_not_a_list" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_deny = "aurora-desk" })
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_a_map" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_deny = { aurora-desk = true } })
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_entry_number" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_deny\":[12]}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_entry_bool" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_deny\":[true]}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_entry_null" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_deny\":[null]}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_deny_null" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_deny\":null}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_registry_string_true" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_registry\":\"true\"}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_registry_number_one" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_registry\":1}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_registry_null" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_registry\":null}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_registry_string_yes" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_registry\":\"yes\"}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_registry_a_list" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_registry\":[true]}"
  }
  expect_failures = [var.apps_config]
}

run "apps_config_data_registry_a_map" {
  command = plan

  variables {
    apps_config = "{\"platform_enabled\":false,\"apps\":{},\"data_registry\":{}}"
  }
  expect_failures = [var.apps_config]
}

# The alarm topic: empty, or an SNS topic ARN in us-east-1.
run "apps_alarm_topic_arn_empty_valid" {
  command = plan

  variables {
    apps_alarm_topic_arn = ""
  }
}

run "apps_alarm_topic_arn_valid" {
  command = plan

  variables {
    apps_alarm_topic_arn = "arn:aws:sns:us-east-1:123456789012:apps-alarms"
  }
}

run "apps_alarm_topic_arn_wrong_region" {
  command = plan

  variables {
    apps_alarm_topic_arn = "arn:aws:sns:eu-west-1:123456789012:apps-alarms"
  }

  expect_failures = [var.apps_alarm_topic_arn]
}

run "apps_alarm_topic_arn_not_an_arn" {
  command = plan

  variables {
    apps_alarm_topic_arn = "me@example.com"
  }

  expect_failures = [var.apps_alarm_topic_arn]
}

run "apps_alarm_topic_arn_a_queue" {
  command = plan

  variables {
    apps_alarm_topic_arn = "arn:aws:sqs:us-east-1:123456789012:q"
  }

  expect_failures = [var.apps_alarm_topic_arn]
}

# A mistyped data switch is refused at plan time (the Lambda would read it as data off for everyone).
run "apps_config_data_key_typo_deny" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data_denny = ["aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_case" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, Data_registry = true })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_bare" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, data = [] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_other_top_level_keys_still_fine" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, platform_note = "x" })
  }
}

run "apps_alarm_topic_arn_short_account" {
  command = plan

  variables {
    apps_alarm_topic_arn = "arn:aws:sns:us-east-1:12345678901:apps-alarms"
  }

  expect_failures = [var.apps_alarm_topic_arn]
}

run "apps_alarm_topic_arn_trailing_junk" {
  command = plan

  variables {
    apps_alarm_topic_arn = "arn:aws:sns:us-east-1:123456789012:apps-alarms:sub"
  }

  expect_failures = [var.apps_alarm_topic_arn]
}

run "apps_config_data_key_typo_dash" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, "data-deny" = ["aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_camel" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, dataDeny = ["aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_leading_space" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, " data_deny" = ["aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_reversed" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, deny_apps = ["aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_nbsp" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, "\u00a0data_deny" = ["aurora-desk"] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_bom" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, "\ufeffdata_apps" = [] })
  }

  expect_failures = [var.apps_config]
}

run "apps_config_data_key_typo_inside" {
  command = plan

  variables {
    apps_config = jsonencode({ platform_enabled = false, apps = {}, metadata = "x" })
  }

  expect_failures = [var.apps_config]
}
