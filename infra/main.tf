variable "alert_email" {
  description = "Who is told that a payment event landed in the DLQ. Empty = alarm without a subscriber."
  type        = string
  default     = ""
}

variable "site_origins" {
  description = "Where the shop page is served from: GitHub Pages, and a local server for development."
  type        = list(string)
  default     = ["https://futusio.github.io", "http://localhost:8421"]
}

variable "model" {
  description = "Anthropic model behind the shop assistant."
  type        = string
  default     = "claude-haiku-5-5"
}

data "aws_caller_identity" "me" {}
data "aws_region" "here" {}

locals {
  # Secrets are created by hand (aws ssm put-parameter). Terraform knows their names, never their values.
  params          = "arn:aws:ssm:${data.aws_region.here.region}:${data.aws_caller_identity.me.account_id}:parameter/monei-lab"
  monei_key       = "/monei-lab/monei-api-key"
  approval_secret = "/monei-lab/approval-secret"
  anthropic_key   = "/monei-lab/anthropic-key"
  access_code     = "/monei-lab/access-code"
}

resource "aws_dynamodb_table" "intents" {
  name         = "monei-lab-intents"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "intentId"

  attribute {
    name = "intentId"
    type = "S"
  }
}

resource "aws_dynamodb_table" "usage" { # one item per day: how many chat requests the demo has served
  name         = "monei-lab-chat-usage"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "day"
  attribute {
    name = "day"
    type = "S"
  }
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}

resource "aws_sqs_queue" "dlq" {
  name                      = "monei-lab-payment-events-dlq"
  message_retention_seconds = 1209600 # 14 days to notice and redrive
}

resource "aws_sqs_queue" "events" {
  name                       = "monei-lab-payment-events"
  visibility_timeout_seconds = 60 # 6 x the consumer timeout, as AWS recommends for Lambda consumers
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 5 # AWS's suggested minimum: a short outage must not send valid events to the DLQ
  })
}

resource "aws_sns_topic" "alerts" {
  name = "monei-lab-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  count     = var.alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# One message in the DLQ = one payment event we could not reconcile. That is never normal.
resource "aws_cloudwatch_metric_alarm" "dlq" {
  alarm_name          = "monei-lab-dlq-not-empty"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# --- Five functions, five roles. Each can touch only what its job needs. ---

module "intent" { # agent's backend: no public URL, called with IAM
  source   = "./modules/fn"
  name     = "monei-lab-intent"
  dist_dir = "${path.root}/../dist/intent"
  env      = { TABLE = aws_dynamodb_table.intents.name, APPROVAL_URL = module.approval.url, APPROVAL_SECRET_PARAM = local.approval_secret }
  statements = [
    { actions = ["dynamodb:PutItem", "dynamodb:GetItem"], resources = [aws_dynamodb_table.intents.arn] },
    { actions = ["ssm:GetParameter"], resources = ["${local.params}/approval-secret"] },
  ]
}

module "approval" { # human's page: public, authenticated by the signed token
  source   = "./modules/fn"
  name     = "monei-lab-approval"
  dist_dir = "${path.root}/../dist/approval"
  public   = true
  env = {
    TABLE                 = aws_dynamodb_table.intents.name
    WEBHOOK_URL           = module.webhook.url
    MONEI_KEY_PARAM       = local.monei_key
    APPROVAL_SECRET_PARAM = local.approval_secret
  }
  statements = [
    { actions = ["dynamodb:GetItem", "dynamodb:UpdateItem"], resources = [aws_dynamodb_table.intents.arn] },
    { actions = ["ssm:GetParameter"], resources = ["${local.params}/approval-secret", "${local.params}/monei-api-key"] },
  ]
}

module "webhook" { # MONEI's callback: public, authenticated by the signature. Cannot read or write intents.
  source   = "./modules/fn"
  name     = "monei-lab-webhook"
  dist_dir = "${path.root}/../dist/webhook"
  public   = true
  env      = { QUEUE_URL = aws_sqs_queue.events.url, MONEI_KEY_PARAM = local.monei_key }
  statements = [
    { actions = ["sqs:SendMessage"], resources = [aws_sqs_queue.events.arn] },
    { actions = ["ssm:GetParameter"], resources = ["${local.params}/monei-api-key"] },
  ]
}

module "consumer" { # the only writer of final statuses. Holds no secret at all.
  source   = "./modules/fn"
  name     = "monei-lab-consumer"
  dist_dir = "${path.root}/../dist/consumer"
  env      = { TABLE = aws_dynamodb_table.intents.name }
  statements = [
    { actions = ["dynamodb:GetItem", "dynamodb:UpdateItem"], resources = [aws_dynamodb_table.intents.arn] },
    { actions = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], resources = [aws_sqs_queue.events.arn] },
  ]
}

module "chat" { # the shop page's backend and the agent's host: public, authenticated by the access code
  source       = "./modules/fn"
  name         = "monei-lab-chat"
  dist_dir     = "${path.root}/../dist/chat"
  public       = true
  cors_origins = var.site_origins
  timeout      = 60 # up to 4 model calls of 12 s each
  env = {
    INTENT_FUNCTION     = module.intent.name
    USAGE_TABLE         = aws_dynamodb_table.usage.name
    ANTHROPIC_KEY_PARAM = local.anthropic_key
    ACCESS_CODE_PARAM   = local.access_code
    MODEL               = var.model
  }
  # No intents table, no queue, no MONEI key: it reaches orders only through the intent function.
  statements = [
    { actions = ["dynamodb:UpdateItem"], resources = [aws_dynamodb_table.usage.arn] },
    { actions = ["lambda:InvokeFunction"], resources = [module.intent.arn] },
    { actions = ["ssm:GetParameter"], resources = ["${local.params}/anthropic-key", "${local.params}/access-code"] },
  ]
}

resource "aws_lambda_event_source_mapping" "consumer" {
  event_source_arn        = aws_sqs_queue.events.arn
  function_name           = module.consumer.arn
  batch_size              = 10
  function_response_types = ["ReportBatchItemFailures"] # without it one bad record fails the whole batch
}

output "approval_url" { value = module.approval.url }
output "webhook_url" { value = module.webhook.url }
output "chat_url" { value = module.chat.url }
output "intent_function" { value = module.intent.name }
output "table" { value = aws_dynamodb_table.intents.name }
output "dlq_url" { value = aws_sqs_queue.dlq.url }
