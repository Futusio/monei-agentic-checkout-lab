// What Terraform sets on the real Lambdas. No AWS call leaves the process: clients are mocked per test file.
Object.assign(process.env, {
  AWS_REGION: 'eu-north-1',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  TABLE: 'intents-test',
  USAGE_TABLE: 'usage-test',
  QUEUE_URL: 'https://sqs.test/queue',
  WEBHOOK_URL: 'https://webhook.test/',
  APPROVAL_URL: 'https://approval.test/',
  MONEI_KEY_PARAM: '/test/monei-api-key',
  APPROVAL_SECRET_PARAM: '/test/approval-secret',
  ACCESS_CODE_PARAM: '/test/access-code',
  ANTHROPIC_KEY_PARAM: '/test/anthropic-key',
  INTENT_FUNCTION: 'intent-test',
  MODEL: 'model-test',
})
