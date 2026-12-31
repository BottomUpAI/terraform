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
# Data: one DynamoDB table (sessions, counters, caches and the job state expire by expires_at; a finished picture's records do not) and one private bucket
# with registry/<name>.json (written by the builds deploy role) and media/
# (written by the platform, kept as long as their game is up). Secrets live in SSM under /apps/,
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
  # The key shared with lefford for the interview page (platform/src/interview.mjs); put by hand, never in Terraform or its state.
  apps_interview_key_param = "/apps/interview-key"

  apps_ceilings = {
    month_usd             = 100
    app_month_usd         = 100
    player_day_usd        = 5
    images_per_player_day = 100
    texts_per_player_day  = 200
  }

  # Same image model and quality as the builder. The image model gets text
  # only, never an image, so image_in is its text-input rate.
  apps_image_model   = "gpt-image-2.6-flare"
  apps_image_quality = "medium"

  # The cheapest current OpenAI model that takes image input on the Responses
  # API, per OpenAI's models and pricing pages on Dec 22, 2026. Prices are
  # dollars per million tokens, standard tier.
  apps_text_model = "gpt-6-luna"
  # Reasoning effort for every text call. A reasoning model spends max_output_tokens on hidden
  # reasoning first (OpenAI's reasoning guide: the limit covers reasoning and visible output), and
  # at the default (medium) a short text can come back empty. gpt-6-luna takes "none"
  # (its model page lists none, low, medium, high, xhigh, max). Change it with the model: a model
  # that doesn't take the value answers 400 and every text job fails (reason openai_rejected).
  apps_text_reasoning_effort = "none"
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
          { value = try(app.caps.ai_usd_per_app_month, 0), max = 100 },
          { value = try(app.caps.ai_usd_per_player_day, 0), max = 5 },
        ] : cap.value == tonumber(cap.value) && cap.value >= 0 && cap.value <= cap.max
      ])
    ]), false)
    error_message = "caps.ai_usd_per_app_month must be a number from 0 to 100 and caps.ai_usd_per_player_day from 0 to 5."
  }

  # An absent cap means the shared budget, so a misspelled one must not pass for absent.
  validation {
    condition = try(alltrue([
      for app in values(jsondecode(var.apps_config).apps) :
      length(setsubtract(keys(try(app.caps, {})), ["ai_usd_per_app_month", "ai_usd_per_player_day"])) == 0
    ]), false)
    error_message = "caps may hold only ai_usd_per_app_month and ai_usd_per_player_day."
  }

  # Live data (apps_data.tf): the apps it is switched on for. Optional; absent means none. The same rules as
  # platform/src/config.mjs (a list of distinct app names, at most 64), so a typo fails the plan and not the Lambda.
  # Every entry must be a JSON string: regex() and tostring() coerce a number or a bool (12 and true would match the
  # name pattern as "12" and "true"), so each entry is also checked to equal its own tostring() (a number or a bool
  # does not, since == does not coerce), and not to be null (tostring(null) is null, and null == null). The list is
  # walked as the decoded tuple, never through tolist(), which would turn a mixed tuple into strings first.
  validation {
    condition = try(
      !can(jsondecode(var.apps_config).data_apps) ? true : (
        length(jsondecode(var.apps_config).data_apps) <= 64 &&
        length(distinct(jsondecode(var.apps_config).data_apps)) == length(jsondecode(var.apps_config).data_apps) &&
        alltrue([
          for n in jsondecode(var.apps_config).data_apps :
          try(n != null && n == tostring(n) && can(regex("^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$", n)), false)
        ])
      ),
      false
    )
    error_message = "data_apps, when apps_config has it, must be a list of at most 64 distinct app names, each a JSON string matching ^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$."
  }

  # Live data's other two keys (platform/src/config.mjs, plans/live-data-switch.md). data_deny: the same rules as data_apps.
  # data_registry: a JSON true or false, nothing else (== does not coerce, so "true", 1 and null are refused). Absent means false.
  validation {
    condition = try(
      !can(jsondecode(var.apps_config).data_deny) ? true : (
        length(jsondecode(var.apps_config).data_deny) <= 64 &&
        length(distinct(jsondecode(var.apps_config).data_deny)) == length(jsondecode(var.apps_config).data_deny) &&
        alltrue([
          for n in jsondecode(var.apps_config).data_deny :
          try(n != null && n == tostring(n) && can(regex("^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$", n)), false)
        ])
      ),
      false
    )
    error_message = "data_deny, when apps_config has it, must be a list of at most 64 distinct app names, each a JSON string matching ^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$."
  }

  validation {
    condition = try(
      !can(jsondecode(var.apps_config).data_registry) ? true : (jsondecode(var.apps_config).data_registry == true || jsondecode(var.apps_config).data_registry == false),
      false
    )
    error_message = "data_registry, when apps_config has it, must be the JSON value true or false."
  }

  # A top-level key that looks like a data switch but is not one (data_denny, Data_registry, data_app) is a typo in an off or
  # on switch (it has data, deny or registry anywhere in it): the plan refuses it (the Lambda reads it as "data off for everyone").
  validation {
    condition = try(alltrue([
      for k in keys(jsondecode(var.apps_config)) : !can(regex("(?i)data|deny|registry", k)) || contains(["data_apps", "data_registry", "data_deny"], k)
    ]), false)
    error_message = "apps_config has a top-level key with data, deny or registry in it that is not data_apps, data_registry or data_deny (a typo?)."
  }

  # AI jobs one player may run at once in an app (platform/src/ai.mjs); absent means 3. The Lambda reads anything
  # else as 1, so a typo would quietly turn parallel jobs off: refuse it at plan time instead.
  validation {
    condition = try(alltrue([
      for app in values(jsondecode(var.apps_config).apps) :
      !can(app.ai_slots) ? true : can(regex("^[1-4]$", jsonencode(app.ai_slots)))
    ]), false)
    error_message = "ai_slots, when an app has it, must be a whole number from 1 to 4."
  }

  # An app's audience (platform/src/audience.mjs, parseAudience): the same rules, so a
  # typo fails the plan here and never reaches the Lambda, which would refuse the whole config.
  # Only Nathan's config can set it; an app's manifest has no such field.
  validation {
    condition = try(alltrue([
      for app in values(jsondecode(var.apps_config).apps) :
      !can(app.audience) ? true : (
        alltrue([for k in keys(app.audience) : contains(["lists", "starter_packs", "mutuals_of", "block_lists", "owner_did", "deny_dids", "max_add"], k)]) &&
        # Each is a list of distinct strings (a map or a repeat is refused by the Lambda, so the plan must refuse it first).
        alltrue([for f in ["lists", "starter_packs", "mutuals_of", "block_lists", "deny_dids"] : !can(app.audience[f]) ? true : (can(tolist(app.audience[f])) && length(distinct(tolist(app.audience[f]))) == length(tolist(app.audience[f])))]) &&
        alltrue([for u in try(app.audience.lists, []) : can(regex("^at://did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)/app\\.bsky\\.graph\\.list/[A-Za-z0-9._~:-]{1,512}$", u))]) &&
        alltrue([for u in try(app.audience.starter_packs, []) : can(regex("^at://did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)/app\\.bsky\\.graph\\.starterpack/[A-Za-z0-9._~:-]{1,512}$", u))]) &&
        alltrue([for u in try(app.audience.mutuals_of, []) : can(regex("^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$", u))]) &&
        alltrue([for u in try(app.audience.deny_dids, []) : can(regex("^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$", u))]) &&
        length(try(app.audience.deny_dids, [])) <= 50 &&
        length(try(app.audience.lists, [])) + length(try(app.audience.starter_packs, [])) + length(try(app.audience.mutuals_of, [])) <= 12 &&
        length(try(app.audience.block_lists, [])) <= 12 &&
        # A block list wins over everything, so every one must be a list the named owner owns.
        (length(try(app.audience.block_lists, [])) == 0 || (
          can(regex("^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$", app.audience.owner_did)) &&
          alltrue([for u in try(app.audience.block_lists, []) : startswith(u, "at://${try(app.audience.owner_did, "")}/app.bsky.graph.list/") && can(regex("^at://[^/]+/app\\.bsky\\.graph\\.list/[A-Za-z0-9._~:-]{1,512}$", u))])
        )) &&
        (!can(app.audience.owner_did) || can(regex("^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$", app.audience.owner_did))) &&
        (!can(app.audience.max_add) || try(app.audience.max_add == floor(app.audience.max_add) && app.audience.max_add >= 0 && app.audience.max_add <= 500, false)) &&
        # Something to admit or to refuse.
        (length(try(app.audience.lists, [])) + length(try(app.audience.starter_packs, [])) + length(try(app.audience.mutuals_of, [])) + length(try(app.audience.block_lists, [])) + length(try(app.audience.deny_dids, [])) > 0)
      )
    ]), false)
    error_message = "apps.<name>.audience may only have lists, starter_packs (at:// URIs), mutuals_of, deny_dids (DIDs, at most 50), block_lists with the owner_did that owns every one, and max_add (0 to 500); at most 12 sources; at least one of them."
  }
}

variable "apps_alarm_topic_arn" {
  description = "An SNS topic ARN the audience alarms notify (a held or repeatedly failing audience refresh). Empty: the alarms exist and show in the console, and tell no one."
  type        = string
  default     = ""

  # Empty, or an SNS topic ARN in this region: a typo fails the plan instead of silently telling no one. (The topic and its
  # subscription are made once by hand: platform/data/ATTENDED.md, section 8. CloudWatch alarms in this account may
  # publish to a topic in it under the topic's default policy.)
  validation {
    condition     = var.apps_alarm_topic_arn == "" || can(regex("^arn:aws:sns:us-east-1:[0-9]{12}:[A-Za-z0-9_-]{1,256}$", var.apps_alarm_topic_arn))
    error_message = "apps_alarm_topic_arn must be empty or an SNS topic ARN in us-east-1 (arn:aws:sns:us-east-1:<account>:<name>)."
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

  # No rule expires media/: a finished picture is kept as long as its game is up (platform/README.md,
  # "Keeping pictures"). Pictures and their records end together: a player's erase, one app's purge, one
  # person's shared picture (platform/scripts/). Do not add an expiry here, and do not put the old one back
  # without running the one-time keep step again: a picture kept in the table but expired here would point at nothing.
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

  # A standard parameter holds 4 KB. The audience lists are not here (they are in the table),
  # so this holds a few dozen people at most; at 4000 bytes the plan says so, not SSM's apply.
  lifecycle {
    precondition {
      # SSM counts bytes, Terraform's length() counts characters: base64 of the text is 4 characters per 3 bytes.
      condition     = length(base64encode(jsonencode(merge(jsondecode(var.apps_config), { ceilings = local.apps_ceilings })))) <= 5336
      error_message = "apps_config is over 4000 bytes: an SSM standard parameter holds 4096. Put people in an audience (lists, starter packs, mutuals), not in allowlist_dids."
    }
  }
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
  function_name = "apps-platform"
  description   = "Akmon app platform (/_platform/* on build.bitterbridge.net)."
  role          = aws_iam_role.apps_platform.arn
  runtime       = "nodejs22.x"
  architectures = ["arm64"]
  handler       = "handler.handler"
  memory_size   = 512
  timeout       = 300
  # 25, not 10: each AI job is a self-invoked worker that holds a slot for up to a minute, and
  # with 10 a burst of 30 sign-ins left them all busy, so a third of page requests (login, callback,
  # polls) were throttled (platform/test/load.test.mjs). AWS keeps 100 of the account's concurrency
  # unreserved, so the account limit must allow it (platform/AUDIENCE.md, step 3). Reserving costs nothing.
  reserved_concurrent_executions = 25 # platform/src/config.mjs CEILINGS.ai_jobs_at_once (16) must stay 9 under this; test/load.test.mjs checks
  filename                       = data.archive_file.apps_platform.output_path
  source_code_hash               = data.archive_file.apps_platform.output_base64sha256

  environment {
    variables = {
      TABLE                 = aws_dynamodb_table.apps_platform.name
      BUCKET                = aws_s3_bucket.apps.bucket
      DOMAIN                = local.build_domain
      CONFIG_PARAM          = aws_ssm_parameter.apps_config.name
      OPENAI_KEY_PARAM      = local.apps_openai_key_param
      INTERVIEW_KEY_PARAM   = local.apps_interview_key_param
      ORIGIN_SECRET_PARAM   = aws_ssm_parameter.apps_origin_secret.name
      REF_SECRET_PARAM      = aws_ssm_parameter.apps_ref_secret.name
      KEYS_PREFIX           = local.apps_keys_prefix
      IMAGE_MODEL           = local.apps_image_model
      IMAGE_QUALITY         = local.apps_image_quality
      TEXT_MODEL            = local.apps_text_model
      TEXT_REASONING_EFFORT = local.apps_text_reasoning_effort
      PRICES                = jsonencode(local.apps_prices)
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

# --- The audience refresh ----------------------------------------------------------------
#
# An hour after an hour, the Lambda reads each app's audience sources (public Bluesky lists,
# starter packs and mutuals, named in apps_config) and stores the members in the table
# (platform/src/audience.mjs). A refresh that fails, shrinks suspiciously or grows past
# max_add keeps the last good list and logs outcome "audience_held" or "audience_failed",
# which the metric filters below count. EventBridge calls the function directly with the event
# {audience_refresh: {}}; a function URL request can never carry that (handler.mjs).
resource "aws_cloudwatch_event_rule" "apps_audience" {
  name                = "apps-audience-refresh"
  description         = "Hourly refresh of the apps' audiences (lists, starter packs, mutuals) into the table."
  schedule_expression = "rate(1 hour)"
}

resource "aws_cloudwatch_event_target" "apps_audience" {
  rule      = aws_cloudwatch_event_rule.apps_audience.name
  target_id = "apps-platform"
  arn       = aws_lambda_function.apps_platform.arn
  input     = jsonencode({ audience_refresh = {} })
}

resource "aws_lambda_permission" "apps_audience_events" {
  statement_id  = "AllowEventBridgeAudienceRefresh"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.apps_platform.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.apps_audience.arn
}

resource "aws_cloudwatch_log_metric_filter" "apps_audience_held" {
  name           = "apps-audience-held"
  log_group_name = aws_cloudwatch_log_group.apps_platform.name
  # The Lambda log lines are text (a timestamp and request id, then our JSON), so a JSON pattern would not match: a quoted term does.
  pattern = "\"audience_held\""

  metric_transformation {
    name      = "AudienceRefreshHeld"
    namespace = "AppsPlatform"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "apps_audience_failed" {
  name           = "apps-audience-failed"
  log_group_name = aws_cloudwatch_log_group.apps_platform.name
  pattern        = "\"audience_failed\""

  metric_transformation {
    name      = "AudienceRefreshFailed"
    namespace = "AppsPlatform"
    value     = "1"
  }
}

# Held: a source shrank or grew past its limit, or the list is too big. Needs a person (the runbook).
resource "aws_cloudwatch_metric_alarm" "apps_audience_held" {
  alarm_name          = "apps-audience-held"
  alarm_description   = "An app's audience refresh was held and the last good list is still in use. Look at the status item and accept or fix (platform/AUDIENCE.md)."
  namespace           = "AppsPlatform"
  metric_name         = "AudienceRefreshHeld"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# Failed three hours running: Bluesky unreachable, or a list deleted. One failure is noise.
resource "aws_cloudwatch_metric_alarm" "apps_audience_failed" {
  alarm_name          = "apps-audience-failed"
  alarm_description   = "An app's audience refresh failed three hours in a row. The last good list is still in use (platform/AUDIENCE.md)."
  namespace           = "AppsPlatform"
  metric_name         = "AudienceRefreshFailed"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

resource "aws_cloudwatch_log_metric_filter" "apps_audience_ok" {
  name           = "apps-audience-ok"
  log_group_name = aws_cloudwatch_log_group.apps_platform.name
  pattern        = "\"audience_ok\""

  metric_transformation {
    name      = "AudienceRefreshOk"
    namespace = "AppsPlatform"
    value     = "1"
  }
}

# Sign-ins and failed AI jobs, as counts only (no alarm: the account's ten free alarms are all used, see platform/README.md). The
# platform's log line names these outcomes itself (src/app.mjs, src/auth.mjs, src/ai.mjs; a test keeps the words in step), so each is a
# plain quoted term like the audience ones. default_value makes a quiet hour a 0, so "no data" can only mean the filter is missing.
resource "aws_cloudwatch_log_metric_filter" "apps_login_refused" {
  name           = "apps-login-refused"
  log_group_name = aws_cloudwatch_log_group.apps_platform.name
  pattern        = "\"login_refused\""

  metric_transformation {
    name          = "LoginRefused"
    namespace     = "AppsPlatform"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_log_metric_filter" "apps_login_allowed" {
  name           = "apps-login-allowed"
  log_group_name = aws_cloudwatch_log_group.apps_platform.name
  pattern        = "\"login_allowed\""

  metric_transformation {
    name          = "LoginAllowed"
    namespace     = "AppsPlatform"
    value         = "1"
    default_value = "0"
  }
}

# An AI job the worker ended failed, pictures and texts alike (the name is the one the platform keeper reads), and a job that could not be started.
resource "aws_cloudwatch_log_metric_filter" "apps_ai_failed" {
  name           = "apps-ai-failed"
  log_group_name = aws_cloudwatch_log_group.apps_platform.name
  pattern        = "\"ai_failed\""

  metric_transformation {
    name          = "PictureFailed"
    namespace     = "AppsPlatform"
    value         = "1"
    default_value = "0"
  }
}

# No successful refresh for three hours, for any reason (a timeout, a crash and a missing schedule leave no line of their own).
# While no app has an audience this is in alarm; it tells no one unless a topic is set.
resource "aws_cloudwatch_metric_alarm" "apps_audience_stale" {
  alarm_name          = "apps-audience-stale"
  alarm_description   = "No audience refresh has succeeded for three hours. The last good list is still in use (platform/AUDIENCE.md). Always in alarm while no app has an audience."
  namespace           = "AppsPlatform"
  metric_name         = "AudienceRefreshOk"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}
