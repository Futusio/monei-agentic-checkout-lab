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
  ttl { # the intent function sets it 30 days ahead: a demo keeps nothing for long
    attribute_name = "deleteAfter"
    enabled        = true
  }
}

resource "aws_dynamodb_table" "usage" { # one item per day and counter: chat requests, orders through the gateway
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

# --- Six functions, six roles. Each can touch only what its job needs. ---

module "intent" { # the order backend: no public URL, called with IAM by chat and gateway
  source   = "./modules/fn"
  name     = "monei-lab-intent"
  dist_dir = "${path.root}/../dist/intent"
  env = {
    TABLE                 = aws_dynamodb_table.intents.name
    APPROVAL_URL          = module.approval.url
    APPROVAL_SECRET_PARAM = local.approval_secret
  }
  statements = [
    { actions = ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem"], resources = [aws_dynamodb_table.intents.arn] },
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

# --- The entrance for agents the shop does not host ---
# agent --MCP over HTTPS--> AgentCore Gateway --invoke--> gateway function --invoke--> intent function

module "gateway" { # turns a gateway tool call into an intent action. No orders table, no secret, no URL of its own.
  source      = "./modules/fn"
  name        = "monei-lab-gateway"
  dist_dir    = "${path.root}/../dist/gateway"
  concurrency = 2 # the entrance is public: at most 2 calls run at once, the rest are refused
  env = {
    INTENT_FUNCTION = module.intent.name
    USAGE_TABLE     = aws_dynamodb_table.usage.name
  }
  statements = [
    { actions = ["lambda:InvokeFunction"], resources = [module.intent.arn] },
    { actions = ["dynamodb:UpdateItem"], resources = [aws_dynamodb_table.usage.arn] }, # the daily order counter
  ]
}

data "aws_iam_policy_document" "agentcore_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock-agentcore.amazonaws.com"]
    }
    condition { # only gateways of this account may take the role
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.me.account_id]
    }
  }
}

resource "aws_iam_role" "agentcore" { # what the gateway itself may do: invoke one function
  name               = "monei-lab-agentcore-gateway-role"
  assume_role_policy = data.aws_iam_policy_document.agentcore_assume.json
}

resource "aws_iam_role_policy" "agentcore" {
  name = "inline"
  role = aws_iam_role.agentcore.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = module.gateway.arn }]
  })
}

resource "aws_bedrockagentcore_gateway" "shop" {
  name          = "monei-lab-shop"
  description   = "MCP entrance to a demo shop in MONEI test mode, for agents the shop does not host"
  role_arn      = aws_iam_role.agentcore.arn
  protocol_type = "MCP"
  # Public on purpose: any agent that has the URL can connect, and the gateway does not say who is calling.
  # What stands behind it: the limits in src/handlers/gateway.ts, test mode at MONEI, and a human who approves and pays.
  authorizer_type = "NONE"
}

resource "aws_bedrockagentcore_gateway_target" "shop" {
  name               = "shop" # tools reach the function as "shop___<tool>"
  gateway_identifier = aws_bedrockagentcore_gateway.shop.gateway_id

  credential_provider_configuration {
    gateway_iam_role {}
  }

  # The tool list an outside agent sees. As in the chat, no tool has a price field.
  target_configuration {
    mcp {
      lambda {
        lambda_arn = module.gateway.arn

        tool_schema {
          inline_payload {
            name        = "list_products"
            description = "List what the shop sells: sku, name and price of each product, the currency, the most one order may cost and the most units of one product. The note says this is a demo in MONEI test mode and how to pay a test order."
            input_schema {
              type = "object"
            }
          }

          inline_payload {
            name        = "create_order"
            description = "Create an order. The shop sets every price. The reply has the priced lines, the total and approvalUrl: give that link to the human, who reviews the order and pays. Nothing is charged until they do, and in this demo no real money moves. Each call makes a new order: to change one, pass its intentId as replaces."
            input_schema {
              type = "object"
              property {
                name        = "items"
                type        = "array"
                required    = true
                description = "Products and quantities."
                items {
                  type = "object"
                  property {
                    name     = "sku"
                    type     = "string"
                    required = true
                  }
                  property {
                    name     = "quantity"
                    type     = "integer"
                    required = true
                  }
                }
              }
              property {
                name        = "budget"
                type        = "integer"
                description = "The human's spending cap in cents, if they gave one. The shop refuses an order that costs more."
              }
              property {
                name        = "replaces"
                type        = "string"
                description = "intentId of an unapproved order of yours that this one replaces."
              }
            }
          }

          inline_payload {
            name        = "get_order"
            description = "Read an order you created: its lines, total and status. CAPTURED means it is paid."
            input_schema {
              type = "object"
              property {
                name     = "intentId"
                type     = "string"
                required = true
              }
            }
          }

          inline_payload {
            name        = "cancel_order"
            description = "Withdraw an order you created, while the human has not approved it yet."
            input_schema {
              type = "object"
              property {
                name     = "intentId"
                type     = "string"
                required = true
              }
            }
          }
        }
      }
    }
  }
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
output "gateway_url" { value = aws_bedrockagentcore_gateway.shop.gateway_url }
output "table" { value = aws_dynamodb_table.intents.name }
output "dlq_url" { value = aws_sqs_queue.dlq.url }
