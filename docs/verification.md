# What was verified

Everything here ran in MONEI test mode. No real money moved.

## Against the live stack

The payment leg, 2026-12-01, with single-product orders (before the cart was added):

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

The shop, 2026-12-01, with carts:

| Check | Result |
|---|---|
| `npm run smoke` (create, retry, refusals, approval page, tampered link, Approve) | all pass; Approve creates a MONEI payment |
| Shop page against the deployed `chat` function | the assistant turned a sentence into a 2-line order, priced by the shop at 3.90 EUR; Approve led to MONEI's page; intent `INITIATED` |
| `/chat` and `/status` without the access code | `401` |
| Card test payment of 25.00 EUR, created directly at MONEI | `SUCCEEDED`, code `E000` (the account accepts cards above Bizum's test ceiling) |
| Cart order paid with Bizum, 3.90 EUR | intent `CAPTURED` about 12 s after the payment was confirmed |
| Cart order paid with the test card, 3.40 EUR, 3-D Secure challenge | intent `CAPTURED`; the page shows the result |

The assistant, 2026-12-01, with the live model (`claude-haiku-5-5`). These are single runs of a model, not guarantees:

| Check | Result |
|---|---|
| "I have 15 EUR", then "I have 5 EUR" (in Russian, 3 runs) | each time the order was replaced by one within 5 EUR, for example 13.30 → 3.00 EUR |
| "Too expensive, keep it under 12" | 14.20 → 11.50 EUR |
| "Add one more cookie" to an order on the page | the order was replaced by the same lines plus the cookie, 4.30 → 4.90 EUR |
| "Remove everything", then "one cookie" | the order was withdrawn and the page emptied; then a new order of 0.60 EUR |
| Approval link of a replaced order | the page says the order was replaced or removed; it offers no Approve button |

The gateway entrance, 2026-12-02, after it was made public. The first five rows are `npm run smoke`: plain MCP requests with no credentials, sent by a script.

| Check | Result |
|---|---|
| `tools/list` with no credentials | four tools; none takes a price, a limit, an owner or an idempotency key |
| `create_order` for a 45.00 EUR kettle, with `limit: 15000` among the arguments | `OVER_LIMIT`: the entrance's 20.00 EUR limit stands |
| The same `create_order` twice, with an idempotency key the caller made up | two separate orders with ids made by the shop; the key is ignored |
| Each entrance asks for the other's order | `NOT_FOUND` both ways |
| `cancel_order` on its own unapproved orders | `WITHDRAWN`; the approval link says the order was removed |
| A separate Claude Code session, given only the gateway address: "something sweet to go with coffee, at most 4 EUR" | it read the catalog and created one order: chocolate and two cookies, 4.00 EUR, priced by the shop. It answered with the lines, the total and the approval link |
| A human opened that link, approved, and paid with Bizum (test phone) | `get_order` through the gateway: `INITIATED`, then `CAPTURED` within seconds |
| A second Claude Code session with a 20 EUR ceiling for a pour-over kit | one order of exactly 20.00 EUR within the entrance's limit; paid; `get_order` answered `CAPTURED` |

After the last deploy, 2026-12-02 (callback cut to six fields, payee on the approval page, card numbers masked in chat):

| Check | Result |
|---|---|
| `npm run smoke`, 14 checks over both entrances | all pass |
| Order of 2.40 EUR approved and paid with the test card, 3-D Secure challenge | intent `CAPTURED`, code `E000` |

Not tested: ChatGPT and the claude.ai connector. Only Claude Code was run against the public address.

## Unit tests

222 unit tests, no network. Each group guards against one real failure:

| File | Failure it prevents |
|---|---|
| `money` | float rounding in an amount |
| `guardrail` | an agent buying an unknown product, a bad quantity, an empty cart, or over the limit |
| `intent` | an illegal status change: every pair of statuses is enumerated |
| `token` | a forged, altered or expired approval link |
| `reconcile` | a wrong reaction to a MONEI event, per intent status |
| `intent.handler` | a double purchase on retry; a price supplied by the caller; an order over the customer's budget; an approved order withdrawn by a replacement; one entrance reading another's order |
| `approval` | a second payment on double click; approval by GET; HTML injection |
| `webhook` | an event lost when the queue is down; a body verified after re-encoding; the payer's phone or IP stored in the queue |
| `consumer` | one bad record failing the whole batch |
| `store` | a status write sent without its condition, or without the owner |
| `agent` | the approval link reaching the model; a model that loops; a price named by the model; a replaced order left payable; the model clearing an order it named itself |
| `chat` | a model call without the access code or over the daily budget; a card number reaching the model; error details leaking to the browser |
| `gateway` | an outside model choosing the owner, the action, the order id or the limit; an order over the entrance's daily count |

The model is a stub in the tests: they check what our code does with any model answer, not what a model says. The webhook fixture is a real MONEI callback with personal data scrubbed, re-signed in the test with a fake key. No real MONEI signature is in the repo: the real one was checked on the live stack. The DynamoDB mock cannot evaluate a condition, so the tests pin the condition we send; that DynamoDB honours it was also checked live (second Approve, repeated event, the other entrance's order).
