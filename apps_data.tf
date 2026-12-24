# Live data for apps: GET /_platform/v1/data/* on every build host (plans/live-data.md).
#
# Two small Lambdas and one cache table. The gate (a function URL behind CloudFront, like
# apps-platform) answers an app's request from the cache table, and when a row is stale it
# invokes the fetcher directly (never a URL). The fetcher is the only thing that makes an
# outbound request, to the hosts a reviewed source file names (platform/data/sources/*.json).
# Nothing it stores is secret: the table is only a cache, so losing it costs one refetch.
#
# The roles are as narrow as the design says. The gate reads and writes the cache table, reads
# exactly two parameters (the config and the origin secret) and the app registry, and may
# invoke the fetcher. The fetcher has the table and its own logs, nothing else: no SSM, no S3,
# no KMS, no invoke. Neither role can touch the apps-platform table, the media or the keys.
#
# Reserved concurrency (gate 10, fetcher 3) caps what a flood can cost, and with apps-platform's
# 25 it must leave at least 100 of the account's concurrency unreserved (platform/data/ATTENDED.md,
# section 1: check the account limit before merging).
#
# CloudFront: /_platform/v1/data/* is an ordered behavior placed BEFORE /_platform/* (the first
# match wins, in config order), so the platform's own behavior is untouched. It is cached
# (default 60 s, at most 300 s: the gate sets the real max-age, and 300 s is how long an off
# switch takes to reach the edge). The cache key is the app (x-akmon-app, set by the same
# viewer-request function from the host, so one app's answer is never another's) and the
# query names the sources declare; CloudFront drops every other query string before the
# request reaches the gate. Per the CloudFront docs, everything in the cache key is also sent
# to the origin automatically. The origin request policy therefore adds nothing: it lists x-akmon-app
# again (harmless, and it keeps the app name reaching the gate even if the cache policy changes) and
# says cookies and query "none". The gate never reads the viewer's address: its limiter is keyed by app.
locals {
  data_gate_name    = "apps-data-gate"
  data_fetcher_name = "apps-data-fetcher"

  # The query names the sources use: the union of their params (one file per source). A name no
  # source declares is not in the cache key, so a stranger's "?x=1" cannot make a cache miss.
  data_source_files = fileset("${path.module}/platform/data/sources", "*.json")
  data_param_names = toset(flatten([
    for f in local.data_source_files :
    keys(try(jsondecode(file("${path.module}/platform/data/sources/${f}")).params, {}))
  ]))
}

# --- Data ---------------------------------------------------------------------

resource "aws_dynamodb_table" "apps_data_cache" {
  name         = "apps-data-cache"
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

  # A cache: nothing here is worth restoring.
  point_in_time_recovery {
    enabled = false
  }
}

# --- The Lambdas --------------------------------------------------------------

data "archive_file" "apps_data_gate" {
  type        = "zip"
  source_dir  = "${path.module}/platform/data/dist/gate"
  output_path = "${path.module}/.terraform/apps-data-gate.zip"
}

data "archive_file" "apps_data_fetcher" {
  type        = "zip"
  source_dir  = "${path.module}/platform/data/dist/fetcher"
  output_path = "${path.module}/.terraform/apps-data-fetcher.zip"
}

resource "aws_cloudwatch_log_group" "apps_data_gate" {
  name              = "/aws/lambda/${local.data_gate_name}"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "apps_data_fetcher" {
  name              = "/aws/lambda/${local.data_fetcher_name}"
  retention_in_days = 30
}

resource "aws_iam_role" "apps_data_gate" {
  name        = local.data_gate_name
  description = "The live data gate Lambda."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role" "apps_data_fetcher" {
  name        = local.data_fetcher_name
  description = "The live data fetcher Lambda."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "apps_data_gate" {
  name = "gate"
  role = aws_iam_role.apps_data_gate.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Reads rows; PutItem takes locks, UpdateItem stamps member_at. The platform's own table is not here.
        Sid    = "Table"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
          "dynamodb:ConditionCheckItem",
        ]
        Resource = aws_dynamodb_table.apps_data_cache.arn
      },
      {
        Sid      = "Registry"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.apps.arn}/registry/*"
      },
      {
        # Exactly the config and the origin secret: not the OpenAI key, the ref secret or the app keys.
        Sid    = "ReadParameters"
        Effect = "Allow"
        Action = ["ssm:GetParameter"]
        Resource = [
          "arn:aws:ssm:us-east-1:${data.aws_caller_identity.current.account_id}:parameter${aws_ssm_parameter.apps_config.name}",
          "arn:aws:ssm:us-east-1:${data.aws_caller_identity.current.account_id}:parameter${aws_ssm_parameter.apps_origin_secret.name}",
        ]
      },
      {
        # Decrypt only, and only through SSM (as in apps.tf).
        Sid      = "SecureStrings"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = "arn:aws:kms:us-east-1:${data.aws_caller_identity.current.account_id}:key/*"
        Condition = {
          StringEquals = { "kms:ViaService" = "ssm.us-east-1.amazonaws.com" }
        }
      },
      {
        Sid      = "Fetcher"
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.apps_data_fetcher.arn
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.apps_data_gate.arn}:*"
      },
    ]
  })
}

resource "aws_iam_role_policy" "apps_data_fetcher" {
  name = "fetcher"
  role = aws_iam_role.apps_data_fetcher.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The Db adapter's addWithCaps is one TransactWriteItems of Update operations. DynamoDB has
        # no IAM action of that name: each operation in it is authorized as its own call (UpdateItem),
        # per "Using IAM with DynamoDB transactions". A fetch writes rows and locks (PutItem), reads
        # (GetItem, Query) and counts the budget (UpdateItem). Rows expire by TTL; the one delete is the
        # fetcher freeing its own refresh lock (a plain DeleteItem), granted in the next statement.
        Sid    = "Table"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
          "dynamodb:ConditionCheckItem",
        ]
        Resource = aws_dynamodb_table.apps_data_cache.arn
      },
      {
        # DeleteItem only on lock items. dynamodb:LeadingKeys is the partition key value of the item the
        # call touches (IAM fine-grained access for DynamoDB); ForAllValues:StringEquals means every
        # leading key in the request must be "data#lock" (cachedb.mjs lockPk). DeleteItem has one key, so
        # a delete of any row, budget counter or marker is denied. The lock free is a plain DeleteItem
        # (document client); it is not part of a TransactWriteItems, which would need the same grant.
        Sid      = "FreeLock"
        Effect   = "Allow"
        Action   = ["dynamodb:DeleteItem"]
        Resource = aws_dynamodb_table.apps_data_cache.arn
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["data#lock"] }
        }
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.apps_data_fetcher.arn}:*"
      },
    ]
  })
}

resource "aws_lambda_function" "apps_data_fetcher" {
  function_name = local.data_fetcher_name
  description   = "Live data fetcher: the only caller of upstream sources (platform/data/)."
  role          = aws_iam_role.apps_data_fetcher.arn
  runtime       = "nodejs22.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  memory_size   = 256
  timeout       = 10
  # Three fetches at once is the most the platform ever makes (its budget is 6 a minute), and
  # setting this to 0 in the console is the emergency stop (platform/data/ATTENDED.md).
  reserved_concurrent_executions = 3
  filename                       = data.archive_file.apps_data_fetcher.output_path
  source_code_hash               = data.archive_file.apps_data_fetcher.output_base64sha256

  environment {
    variables = {
      TABLE = aws_dynamodb_table.apps_data_cache.name
    }
  }

  depends_on = [aws_cloudwatch_log_group.apps_data_fetcher]
}

# The gate invokes the fetcher asynchronously (Event). Lambda's defaults retry a failed or throttled async
# invoke for up to 6 hours and twice on error, so after the emergency stop (concurrency 0) hours of queued
# refreshes would replay when it is lifted. A refresh older than a minute is of no use (the next request
# asks again), and a failed one is not retried: the row's own back-off decides the next attempt.
resource "aws_lambda_function_event_invoke_config" "apps_data_fetcher" {
  function_name                = aws_lambda_function.apps_data_fetcher.function_name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_lambda_function" "apps_data_gate" {
  function_name                  = local.data_gate_name
  description                    = "Live data gate (/_platform/v1/data/* on build.bitterbridge.net)."
  role                           = aws_iam_role.apps_data_gate.arn
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  handler                        = "index.handler"
  memory_size                    = 128
  timeout                        = 5
  reserved_concurrent_executions = 10
  filename                       = data.archive_file.apps_data_gate.output_path
  source_code_hash               = data.archive_file.apps_data_gate.output_base64sha256

  environment {
    variables = {
      TABLE               = aws_dynamodb_table.apps_data_cache.name
      BUCKET              = aws_s3_bucket.apps.bucket
      CONFIG_PARAM        = aws_ssm_parameter.apps_config.name
      ORIGIN_SECRET_PARAM = aws_ssm_parameter.apps_origin_secret.name
      FETCHER_FUNCTION    = aws_lambda_function.apps_data_fetcher.function_name
    }
  }

  depends_on = [aws_cloudwatch_log_group.apps_data_gate]
}

resource "aws_lambda_function_url" "apps_data_gate" {
  function_name      = aws_lambda_function.apps_data_gate.function_name
  authorization_type = "NONE"
}

# Both grants a NONE-auth function URL needs, as for apps-platform.
resource "aws_lambda_permission" "apps_data_gate_url" {
  statement_id           = "FunctionURLAllowPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.apps_data_gate.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "apps_data_gate_url_invoke" {
  statement_id             = "FunctionURLAllowInvokeAction"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.apps_data_gate.function_name
  principal                = "*"
  invoked_via_function_url = true
}

# --- CloudFront policies for /_platform/v1/data/* -------------------------------------

# The key is the app and the sources' query names. min 0 so the gate's own max-age (never over 300) wins.
resource "aws_cloudfront_cache_policy" "build_data" {
  name        = "build-bitterbridge-net-data"
  comment     = "Live data: keyed on the app and the sources' params"
  min_ttl     = 0
  default_ttl = 60
  max_ttl     = 300

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true

    headers_config {
      header_behavior = "whitelist"
      headers {
        items = ["x-akmon-app"]
      }
    }

    cookies_config {
      cookie_behavior = "none"
    }

    query_strings_config {
      # An empty whitelist is not allowed: with no source files there is no name to key on.
      query_string_behavior = length(local.data_param_names) == 0 ? "none" : "whitelist"
      dynamic "query_strings" {
        for_each = length(local.data_param_names) == 0 ? [] : [1]
        content {
          items = sort(tolist(local.data_param_names))
        }
      }
    }
  }
}

# The cache policy already sends x-akmon-app and the query names to the origin (everything in the cache key
# is forwarded automatically), so this adds nothing new: x-akmon-app is listed again on purpose, because the
# gate's isolation between apps depends on it and a policy with no items is a needless thing to be wrong about.
# The viewer's address is not forwarded: nothing reads it (the limiter is keyed by app only). No cookies,
# no other query strings.
resource "aws_cloudfront_origin_request_policy" "build_data" {
  name    = "build-bitterbridge-net-data"
  comment = "Live data: x-akmon-app (also in the cache key) and nothing else"

  headers_config {
    header_behavior = "whitelist"
    headers {
      items = ["x-akmon-app"]
    }
  }

  cookies_config {
    cookie_behavior = "none"
  }

  query_strings_config {
    query_string_behavior = "none"
  }
}

# No Cache-Control here: the gate's own max-age decides how long the edge keeps an answer.
resource "aws_cloudfront_response_headers_policy" "build_data" {
  name = "build-bitterbridge-net-data"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }

    content_type_options {
      override = true
    }

    content_security_policy {
      content_security_policy = "default-src 'none'; frame-ancestors 'none'"
      override                = true
    }
  }

  custom_headers_config {
    items {
      header   = "X-Robots-Tag"
      value    = "noindex, nofollow"
      override = true
    }
  }
}

# --- Alarms ---------------------------------------------------------------------------

# The cost alarm. A request that reaches the gate costs a fraction of a cent per thousand (Lambda
# request and a few ms at 128 MB on arm64, a table read, CloudFront), so the cost IS the request count.
# The plausible peak is 300 players at 20 calls a day: 6,000 calls a day, and the edge answers most of them
# without the gate. 50,000 an hour is about 8x that peak even if a whole day arrived in one hour, plus margin,
# and at that rate the bill is roughly $0.07 an hour: the alarm fires long before money matters.
resource "aws_cloudwatch_metric_alarm" "apps_data_gate_invocations" {
  alarm_name          = "apps-data-gate-invocations"
  alarm_description   = "The live data gate ran 50000 times in an hour: far above any plausible use. Look at the log (the app field), then put that app in data_deny, or set data_registry to false and empty data_apps, or lower the gate's reserved concurrency (platform/data/ATTENDED.md)."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = aws_lambda_function.apps_data_gate.function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 50000
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# The fetch budget is 6 a minute (360 an hour). What the budget limits is fetches that were made, not
# invocations: a refused refresh (budget spent, row backed off, a lock held) also invokes the fetcher
# and returns at once. So the alarm that means "the budget is not holding" counts the fetcher's own
# attempts: platform/data/src/fetcher.mjs logs one JSON line per refresh with an outcome: "fetched" (a
# token was spent and the answer was kept), "failed" (a token was spent and the fetch or the pick failed)
# or "refused" (before any token). A failed attempt spends a token too, so the filter counts both with
# CloudWatch's OR terms (`?"a" ?"b"`). Lambda log lines are text with the JSON inside, so as the audience
# filters in apps.tf do, the pattern is quoted terms and not a JSON pattern.
resource "aws_cloudwatch_log_metric_filter" "apps_data_fetch_attempts" {
  name           = "apps-data-fetch-attempts"
  log_group_name = aws_cloudwatch_log_group.apps_data_fetcher.name
  pattern        = "?\"fetched\" ?\"failed\""

  metric_transformation {
    name      = "DataFetchAttempts"
    namespace = "AppsData"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "apps_data_fetch_invocations" {
  alarm_name          = "apps-data-fetch-invocations"
  alarm_description   = "The live data fetcher made more than 360 upstream fetch attempts (successful or failed) in an hour, the budget's ceiling (6 a minute): the budget is not holding. Set its reserved concurrency to 0 and look (platform/data/ATTENDED.md)."
  namespace           = "AppsData"
  metric_name         = "DataFetchAttempts"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 360
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# A fetcher lock that could not be freed. The IAM LeadingKeys condition on DeleteItem is untested against real IAM
# (platform/data/ATTENDED.md), and a failure there would be silent: the lock lapses by itself in 10 s. The only sign is
# this line, outcome "lock_not_freed" with reason "lock_stuck"; neither contains "fetched" or "failed", so the
# attempts filter above never counts it.
resource "aws_cloudwatch_log_metric_filter" "apps_data_lock_stuck" {
  name           = "apps-data-lock-stuck"
  log_group_name = aws_cloudwatch_log_group.apps_data_fetcher.name
  pattern        = "\"lock_not_freed\""

  metric_transformation {
    name      = "DataLockStuck"
    namespace = "AppsData"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "apps_data_lock_stuck" {
  alarm_name          = "apps-data-lock-stuck"
  alarm_description   = "The live data fetcher could not free a lock it took (outcome lock_not_freed): after the first deploy this means its IAM DeleteItem condition on the lock rows is not working (platform/data/ATTENDED.md)."
  namespace           = "AppsData"
  metric_name         = "DataLockStuck"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# Runaway refusals: Invocations counts every refresh the gate asked for, including the ones the fetcher
# refused at once, so it is a looser signal than the alarm above. The gate's own limits keep it far below
# this in normal use; 2,400 an hour is 40 a minute.
resource "aws_cloudwatch_metric_alarm" "apps_data_fetch_calls" {
  alarm_name          = "apps-data-fetch-calls"
  alarm_description   = "The live data fetcher was invoked more than 2400 times in an hour, most of them refused at once by its budget or back-off: something is asking for refreshes in a loop. Look at the gate and fetcher logs (platform/data/ATTENDED.md)."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = aws_lambda_function.apps_data_fetcher.function_name }
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 2400
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# Also rises on purpose when the emergency stop (reserved concurrency 0) is set.
resource "aws_cloudwatch_metric_alarm" "apps_data_fetch_throttles" {
  alarm_name          = "apps-data-fetch-throttles"
  alarm_description   = "The live data fetcher was throttled (its 3 slots are busy, or its reserved concurrency was set to 0 on purpose) (platform/data/ATTENDED.md)."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = aws_lambda_function.apps_data_fetcher.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# The gate answers refusals itself (4xx); a Lambda error is a crash or a timeout, which the edge shows as 5xx.
resource "aws_cloudwatch_metric_alarm" "apps_data_gate_errors" {
  alarm_name          = "apps-data-gate-errors"
  alarm_description   = "The live data gate failed (a crash or a timeout) five or more times in five minutes: apps get 5xx (platform/data/ATTENDED.md)."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.apps_data_gate.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}

# The gate's own refusals of the platform (503 "platform unavailable" / "closed") are returned, not thrown,
# so the Errors alarm above never sees them. A function URL publishes Url5xxCount (AWS/Lambda, dimension
# FunctionName, Sum) for every 5xx it returns, thrown or not.
resource "aws_cloudwatch_metric_alarm" "apps_data_gate_5xx" {
  alarm_name          = "apps-data-gate-5xx"
  alarm_description   = "The live data gate's function URL returned 5xx five or more times in five minutes (a crash, a timeout, or its own 503 when the config or secret is unreadable): apps get errors (platform/data/ATTENDED.md)."
  namespace           = "AWS/Lambda"
  metric_name         = "Url5xxCount"
  dimensions          = { FunctionName = aws_lambda_function.apps_data_gate.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.apps_alarm_topic_arn == "" ? [] : [var.apps_alarm_topic_arn]
}
