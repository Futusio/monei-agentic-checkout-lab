# Agentic checkout guardrail for MONEI

A prototype of the payment leg for a shopping agent: the agent asks to buy, a human approves, MONEI takes the money, and the agent learns the result. It runs on AWS Lambda in MONEI test mode and was verified end to end with a Bizum test payment.

It is a learning prototype, not production code. It was written with Claude Code; I reviewed and can explain the decisions below.

## The flow

```
agent ──invoke (IAM)──► intent λ ──► DynamoDB: CREATED
                           │ returns approvalUrl to the agent's host, not to the model
human ──GET──► approval λ      shows "1 x Specialty coffee 250 g, 4.50 EUR"
human ──POST─► approval λ ──► CREATED→APPROVED ──► MONEI: create payment ──► INITIATED
                           └─ 303 to MONEI's hosted page; the human pays with Bizum (SCA in the bank app)
MONEI ──callback──► webhook λ ──verify signature──► SQS ──► consumer λ ──► CAPTURED / FAILED
                                                     └─ 5 failed receives ──► DLQ ──► alarm
agent ──invoke──► intent λ: status
```

Four functions, four IAM roles:

| Function | Caller | Credential | May touch |
|---|---|---|---|
| `intent` | the agent's host | IAM (`lambda:InvokeFunction`), no public URL | put/get intent, approval secret |
| `approval` | the human | signed link, 15 minutes | get/update intent, approval secret, MONEI key |
| `webhook` | MONEI | signature over the raw body | send to SQS, MONEI key |
| `consumer` | SQS | none | get/update intent |

## Decisions

1. **The agent names a product and a quantity. It never names a price.** Price, currency and total come from the server catalog. A prompt injection can make the agent ask for something; it cannot change what that costs.
2. **The agent's role cannot create a payment.** The `intent` role has no access to the MONEI key. Only the approval page creates a payment.
3. **The payment URL never reaches the model.** The agent receives an approval link for its host to display. MONEI's payment URL exists only as a redirect in the human's browser.
4. **Two approvals, two owners.** Our page fixes what is being bought. Strong customer authentication happens at MONEI and the bank. This prototype does not authenticate the buyer on our side: the signed link is a bearer credential, returned to the agent's host. If the host passes it to a model that can make HTTP requests, the model can approve, and the bank's SCA is the only human step left.
5. **GET shows, POST approves.** Mail scanners and link previews fetch URLs. A GET that approved would let them spend money.
6. **The state machine lives in the database.** Every status change is one conditional DynamoDB write (`status IN (...allowed)`). Two concurrent Approve clicks produce one payment, because only one write can move `CREATED → APPROVED`. The losing click is redirected to the same page, which links to the winner's payment.
7. **Idempotent intent creation.** The intent id is a hash of the caller's idempotency key, and the insert is conditional. A retried agent call returns the same intent. The same key with a different cart is refused.
8. **The webhook only authenticates and enqueues.** A slow or broken database cannot fail MONEI's callback. A queue outage returns 5xx so MONEI retries.
9. **The signature is checked against the raw bytes**, never against re-serialised JSON.
10. **The consumer trusts the event's signature, not its content.** It checks the paid amount and currency against the approved intent, and the payment id against the one we created. A mismatch is rejected to the DLQ and raises the alarm.
11. **Out-of-order and repeated events are safe.** A duplicate is acknowledged without a write. A late `FAILED` after `CAPTURED` is ignored. `CAPTURED` may follow `FAILED`, because the payer can retry on MONEI's page and money taken always wins.
12. **Money is integer cents everywhere.** No float touches an amount.
13. **Secrets are in SSM, created by hand.** Terraform knows parameter names, never values, so nothing secret is in state.

## Verified against the live stack (2026-12-01, MONEI test mode)

| Check | Result |
|---|---|
| Bizum test payment, 4.50 EUR | intent `CAPTURED` about 6 s after payment, code `E000` |
| Bizum test payment, 5.00 EUR (declined by the test bank) | intent `FAILED`, code `E651` |
| Callback without a signature, and signed with a wrong key | `401`, intent unchanged |
| Correctly signed repeat of the success event | acknowledged, "duplicate delivery", no write |
| Signed `FAILED` for an already captured intent | ignored as stale |
| Signed success with a different amount | rejected on every receive, sent to the DLQ; the alarm fired about 2 minutes later |
| Second Approve on the same link | `303` back to the page, which links to the same payment; no second payment |
| Return from MONEI after paying | the page shows `CAPTURED` with the order details |

`npm run smoke` repeats everything up to the point where a human pays.

## Tests

139 unit tests, no network. Each group guards against one real failure:

| File | Failure it prevents |
|---|---|
| `money` | float rounding in an amount |
| `guardrail` | an agent buying an unknown product, a bad quantity, or over the limit |
| `intent` | an illegal status change: every pair of statuses is enumerated |
| `token` | a forged, altered or expired approval link |
| `reconcile` | a wrong reaction to a MONEI event, per intent status |
| `intent.handler` | a double purchase on retry; a price supplied by the caller |
| `approval` | a second payment on double click; approval by GET; HTML injection |
| `webhook` | an event lost when the queue is down; a body verified after re-encoding |
| `consumer` | one bad record failing the whole batch |
| `store` | a status write sent without its condition |

The webhook fixture is a real MONEI callback with personal data scrubbed, re-signed in the test with a fake key. No real MONEI signature is in the repo: the real one was checked on the live stack. The DynamoDB mock cannot evaluate a condition, so the tests pin the condition we send; that DynamoDB honours it was also checked live (second Approve, repeated event).

## Known gaps

- **No sweeper.** An intent stays `APPROVED` or `INITIATED` forever if the Lambda dies mid-approval, if the payer abandons the page (MONEI does not call back on expiry), or if a callback never arrives after the payer paid. The last case is the serious one: MONEI holds the money and we do not know. Production needs a scheduled job that asks MONEI for the status of old open intents.
- **Refunds are not modelled.** A `REFUNDED` event is rejected to the DLQ for a human; the intent stays `CAPTURED`.
- **Lost response on payment creation.** MONEI's create call has no idempotency key. If MONEI creates the payment but the response is lost, the intent is closed as `FAILED` and the payment is orphaned. Nobody holds its URL, so it cannot be paid, but the sweeper should cancel it.
- **No timestamp window on the signature.** MONEI's SDK does not check the age of `t`, so an old signed event can be replayed. Here a replay changes nothing (decision 11). A window is not trivial either: per MONEI's docs a payment callback is signed once, so a retry hours later carries the original `t`.
- **The webhook function holds the full API key** only to verify signatures (`v1`). Per MONEI's docs, a payment created with a scoped API key is signed with that key's separate signing secret (`v2`). That is the fix: a scoped key for the approval function, and only its signing secret for the webhook. Not done and not tested here.
- **No buyer authentication on the approval page** (decision 4), and no rate limiting or WAF in front of the two public Function URLs.
- **The catalog is three hard-coded products**, and the spending limit is one constant, not a per-user policy.
- **Secrets are cached for 5 minutes** per warm Lambda. After a MONEI key rotation, callbacks get `401` for up to that long; I have not confirmed that MONEI retries a `401`.
- **Intents do not expire, and an idempotency key is spent for good.** A retried create issues a fresh 15-minute link for an intent still `CREATED`, at the price fixed at creation. A key whose intent ended `FAILED` returns that dead intent; a new purchase needs a new key.
- **The raw callback, with the payer's phone number, is stored in SQS** and for up to 14 days in the DLQ. It is never logged.
- **Operations are minimal.** The alarm notifies once, on the first message in the DLQ, and has no subscriber unless `alert_email` is set. There is no alarm on the age of the main queue, and the table has no point-in-time recovery.
- **No MCP wrapper yet.** The `intent` function is the backend an MCP tool would call.

## Run it

Requires Node 22+, Terraform 1.10+, AWS credentials, and a MONEI test API key.

```
aws ssm put-parameter --name /monei-lab/monei-api-key  --type SecureString --value 'pk_test_...'
aws ssm put-parameter --name /monei-lab/approval-secret --type SecureString --value "$(openssl rand -hex 32)"

npm ci
npm run check                 # types + unit tests
npm run build                 # dist/<function>/index.js
terraform -chdir=infra init
terraform -chdir=infra apply
npm run smoke                 # against the deployed stack
```

Then open the payment link the smoke script prints and pay with Bizum, phone `+34500000000`. Amounts under 5 EUR are approved in test mode.

`infra/versions.tf` points the Terraform state at my own S3 bucket; change it before `init`.

## Layout

```
src/domain/    pure functions: catalog, guardrail, state machine, token, reconcile, money
src/lib/       thin AWS and MONEI wrappers: config (SSM), store (DynamoDB), monei, html
src/handlers/  one file per Lambda
infra/         Terraform; modules/fn = one Lambda with its own role and log group
test/          vitest; fixtures/ holds a real MONEI callback
scripts/       smoke test for the deployed stack
```
