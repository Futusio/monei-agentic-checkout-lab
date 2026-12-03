# One Lambda = its own role, its own log group, its own zip. Optionally a public Function URL.

variable "name" { type = string }
variable "dist_dir" { type = string }
variable "timeout" {
  type    = number
  default = 10
}
variable "env" {
  type    = map(string)
  default = {}
}
variable "public" {
  type    = bool
  default = false
}
variable "cors_origins" {
  description = "Web origins whose pages may call the public URL from a browser. Empty = no CORS."
  type        = list(string)
  default     = []
}
variable "concurrency" {
  description = "Most copies that may run at once. -1 = no limit of its own."
  type        = number
  default     = -1
}
variable "statements" {
  description = "IAM permissions beyond writing its own logs"
  type        = list(object({ actions = list(string), resources = list(string) }))
  default     = []
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "this" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this.arn}:*"]
  }
  dynamic "statement" {
    for_each = var.statements
    content {
      actions   = statement.value.actions
      resources = statement.value.resources
    }
  }
}

resource "aws_iam_role" "this" {
  name               = "${var.name}-role"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

resource "aws_iam_role_policy" "this" {
  name   = "inline"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.this.json
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 7
}

data "archive_file" "this" {
  type        = "zip"
  source_dir  = var.dist_dir # esbuild output; run `npm run build` before plan
  output_path = "${path.root}/.build/${var.name}.zip"
}

resource "aws_lambda_function" "this" {
  function_name    = var.name
  role             = aws_iam_role.this.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.this.output_path
  source_code_hash = data.archive_file.this.output_base64sha256
  timeout          = var.timeout
  memory_size      = 256

  reserved_concurrent_executions = var.concurrency

  environment {
    variables = var.env
  }

  depends_on = [aws_cloudwatch_log_group.this, aws_iam_role_policy.this]
}

resource "aws_lambda_function_url" "this" {
  count              = var.public ? 1 : 0
  function_name      = aws_lambda_function.this.function_name
  authorization_type = "NONE" # the handler authenticates the caller itself (signature, token or access code)

  # CORS tells browsers which pages may read the answer. It is not access control: curl ignores it.
  dynamic "cors" {
    for_each = length(var.cors_origins) > 0 ? [1] : []
    content {
      allow_origins = var.cors_origins
      allow_methods = ["GET", "POST"]
      allow_headers = ["content-type", "x-demo-code"]
      max_age       = 3600
    }
  }
}

# A public Function URL needs both permissions since Oct 2025; Terraform adds neither on its own.
resource "aws_lambda_permission" "url" {
  count                  = var.public ? 1 : 0
  statement_id           = "public-url"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.this.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "url_invoke" {
  count                    = var.public ? 1 : 0
  statement_id             = "public-url-invoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.this.function_name
  principal                = "*"
  invoked_via_function_url = true
}

output "arn" { value = aws_lambda_function.this.arn }
output "name" { value = aws_lambda_function.this.function_name }
output "url" { value = var.public ? aws_lambda_function_url.this[0].function_url : null }
