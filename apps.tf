# The Akmon app platform: one Lambda that gives build bot apps sign-in, a
# per-player store and metered AI, at /_platform/* on every build's host.
#
# CloudFront sends /_platform/* to the Lambda's function URL (build.tf). A
# viewer-request function (build/platform_request.js) sets x-akmon-app from
# the host and drops any client value, so the app always comes from the host.
# The function URL's auth is NONE (OAC would make browsers sign every request
# body); the origin instead carries a secret header, X-Origin-Verify, that the
# platform checks.
#
# The code lives in platform/ and ships as the committed bundle in
# platform/dist/, zipped here, so one apply ships the infrastructure and the
# code together. CI fails if the bundle doesn't match the source.
#
# The per-app config (which apps are on, who is invited, their caps, and the
# platform flag) holds players' DIDs, so it is not in this public repo. It is
# the sensitive variable apps_config, fed from the Actions secret APPS_CONFIG,
# and written to SSM with the ceilings below. The variable has no default: a
# plan without the secret fails instead of wiping the config.
#
# The ceilings are public and fixed. Config can lower a cap, never raise it
# past these; the platform checks all three money caps before every AI call
# and the lowest wins.
#
# Data: one DynamoDB table (items expire by expires_at) and one private bucket
# with registry/<name>.json (written by the builds deploy role) and media/
# (written by the platform, kept 31 days). Secrets live in SSM under /apps/,
# readable only by the platform role. The OpenAI key is the one Terraform
# never touches, so it never reaches state.
locals {
  apps_bucket      = "apps.${local.build_domain}"
  apps_ssm_prefix  = "/apps/"
  apps_keys_prefix = "/apps/keys/"

  # The apps project's OpenAI key. Terraform names it and never manages it:
  # it is put by hand at rollout (platform/README.md), so neither the key nor
  # a placeholder is ever in state or plan. The role's ssm:GetParameter on
  # /apps/* covers it; until it is put, AI calls fail closed.
  apps_openai_key_param = "/apps/openai-api-key"

  apps_ceilings = {
    month_usd             = 50
    app_month_usd         = 45
    player_day_usd        = 5
    images_per_player_day = 20
    texts_per_player_day  = 40
  }

  # Same image model and quality as the builder. The image model gets text
  # only, never an image, so image_in is its text-input rate.
  apps_image_model   = "gpt-image-2.6-flare"
  apps_image_quality = "medium"

  # The cheapest current OpenAI model that takes image input on the Responses
  # API, per OpenAI's models and pricing pages on Dec 22, 2026. Prices are
  # dollars per million tokens, standard tier.
  apps_text_model = "gpt-6-luna"
  apps_prices = {
    text_in   = 0.10
    text_out  = 0.50
    image_in  = 5.00
    image_out = 30.00
  }
}

variable "apps_config" {
  description = "Per-app platform config as JSON: {platform_enabled, apps: {<name>: {enabled, allowlist_dids, caps}}}. From the Actions secret APPS_CONFIG."
  type        = string
  sensitive   = true

  validation {
    condition = try(
      (jsondecode(var.apps_config).platform_enabled == true || jsondecode(var.apps_config).platform_enabled == false) &&
      can(keys(jsondecode(var.apps_config).apps)),
      false
    )
    error_message = "apps_config must be JSON with platform_enabled (a bool) and apps (an object)."
  }

  validation {
    condition = try(alltrue([
      for name in keys(jsondecode(var.apps_config).apps) : can(regex("^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$", name))
    ]), false)
    error_message = "Every app name in apps_config must match ^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$."
  }

  validation {
    condition = try(alltrue([
      for app in values(jsondecode(var.apps_config).apps) :
      (app.enabled == true || app.enabled == false) &&
      alltrue([for did in tolist(app.allowlist_dids) : can(regex("^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$", did))])
    ]), false)
    error_message = "Every app in apps_config needs enabled (a bool) and allowlist_dids (a list of did:plc or did:web)."
  }

  validation {
    condition = try(alltrue([
      for app in values(jsondecode(var.apps_config).apps) : alltrue([
        for cap in [
          { value = try(app.caps.ai_usd_per_app_month, 0), max = 45 },
          { value = try(app.caps.ai_usd_per_player_day, 0), max = 5 },
        ] : cap.value == tonumber(cap.value) && cap.value >= 0 && cap.value <= cap.max
      ])
    ]), false)
    error_message = "caps.ai_usd_per_app_month must be a number from 0 to 45 and caps.ai_usd_per_player_day from 0 to 5."
  }
}

data "aws_caller_identity" "current" {}

# --- Data ---------------------------------------------------------------------

resource "aws_dynamodb_table" "apps_platform" {
  name         = "apps-platform"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }
}

resource "aws_s3_bucket" "apps" {
  bucket = local.apps_bucket
}

resource "aws_s3_bucket_public_access_block" "apps" {
  bucket                  = aws_s3_bucket.apps.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "apps" {
  bucket = aws_s3_bucket.apps.id

  rule {
    id     = "expire-media"
    status = "Enabled"

    filter {
      prefix = "media/"
    }

    expiration {
      days = 31
    }
  }

  rule {
    id     = "abort-stale-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# --- Secrets and config (SSM) -----------------------------------------------

resource "random_password" "apps_origin_secret" {
  length  = 48
  special = false
}

resource "random_password" "apps_ref_secret" {
  length  = 48
  special = false
}

resource "aws_ssm_parameter" "apps_config" {
  name  = "/apps/config"
  type  = "SecureString"
  value = jsonencode(merge(jsondecode(var.apps_config), { ceilings = local.apps_ceilings }))
}

resource "aws_ssm_parameter" "apps_origin_secret" {
  name  = "/apps/origin-secret"
  type  = "SecureString"
  value = random_password.apps_origin_secret.result
}

resource "aws_ssm_parameter" "apps_ref_secret" {
  name  = "/apps/ref-secret"
  type  = "SecureString"
  value = random_password.apps_ref_secret.result
}

# --- The Lambda ---------------------------------------------------------------

data "archive_file" "apps_platform" {
  type        = "zip"
  source_dir  = "${path.module}/platform/dist"
  output_path = "${path.module}/.terraform/apps-platform.zip"
}

resource "aws_cloudwatch_log_group" "apps_platform" {
  name              = "/aws/lambda/apps-platform"
  retention_in_days = 30
}

resource "aws_iam_role" "apps_platform" {
  name        = "apps-platform"
  description = "The Akmon app platform Lambda."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "apps_platform" {
  name = "platform"
  role = aws_iam_role.apps_platform.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "Table"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:BatchGetItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:ConditionCheckItem",
        ]
        Resource = aws_dynamodb_table.apps_platform.arn
      },
      {
        Sid      = "Media"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.apps.arn}/media/*"
      },
      {
        Sid      = "ListMedia"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.apps.arn
        Condition = {
          StringLike = { "s3:prefix" = ["media/", "media/*"] }
        }
      },
      {
        Sid      = "Registry"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.apps.arn}/registry/*"
      },
      {
        Sid      = "ReadParameters"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "arn:aws:ssm:us-east-1:${data.aws_caller_identity.current.account_id}:parameter${local.apps_ssm_prefix}*"
      },
      {
        Sid      = "WriteAppKeys"
        Effect   = "Allow"
        Action   = ["ssm:PutParameter"]
        Resource = "arn:aws:ssm:us-east-1:${data.aws_caller_identity.current.account_id}:parameter${local.apps_keys_prefix}*"
      },
      {
        Sid      = "SecureStrings"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:Encrypt"]
        Resource = "arn:aws:kms:us-east-1:${data.aws_caller_identity.current.account_id}:key/*"
        Condition = {
          StringEquals = { "kms:ViaService" = "ssm.us-east-1.amazonaws.com" }
        }
      },
      {
        Sid      = "Worker"
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.apps_platform.arn
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.apps_platform.arn}:*"
      },
    ]
  })
}

resource "aws_lambda_function" "apps_platform" {
  function_name                  = "apps-platform"
  description                    = "Akmon app platform (/_platform/* on build.bitterbridge.net)."
  role                           = aws_iam_role.apps_platform.arn
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  handler                        = "handler.handler"
  memory_size                    = 512
  timeout                        = 300
  reserved_concurrent_executions = 10
  filename                       = data.archive_file.apps_platform.output_path
  source_code_hash               = data.archive_file.apps_platform.output_base64sha256

  environment {
    variables = {
      TABLE               = aws_dynamodb_table.apps_platform.name
      BUCKET              = aws_s3_bucket.apps.bucket
      DOMAIN              = local.build_domain
      CONFIG_PARAM        = aws_ssm_parameter.apps_config.name
      OPENAI_KEY_PARAM    = local.apps_openai_key_param
      ORIGIN_SECRET_PARAM = aws_ssm_parameter.apps_origin_secret.name
      REF_SECRET_PARAM    = aws_ssm_parameter.apps_ref_secret.name
      KEYS_PREFIX         = local.apps_keys_prefix
      IMAGE_MODEL         = local.apps_image_model
      IMAGE_QUALITY       = local.apps_image_quality
      TEXT_MODEL          = local.apps_text_model
      PRICES              = jsonencode(local.apps_prices)
    }
  }

  depends_on = [aws_cloudwatch_log_group.apps_platform]
}

resource "aws_lambda_function_url" "apps_platform" {
  function_name      = aws_lambda_function.apps_platform.function_name
  authorization_type = "NONE"
}

# A NONE-auth function URL needs both grants. The second is limited to calls
# that come through the URL, so nobody else can invoke the function directly.
resource "aws_lambda_permission" "apps_platform_url" {
  statement_id           = "FunctionURLAllowPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.apps_platform.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "apps_platform_url_invoke" {
  statement_id             = "FunctionURLAllowInvokeAction"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.apps_platform.function_name
  principal                = "*"
  invoked_via_function_url = true
}
