# Design decisions

The full list behind the short version in the [README](../README.md).

## The flow

```
browser ──POST /chat──► chat λ ──► model: "I have 5 EUR, something to go with coffee"
                          │  model calls create_order(items, budget)
                          ├──invoke (IAM)──► intent λ ──► DynamoDB: CREATED
                          │                           └─ the order it replaces: CREATED→WITHDRAWN
                          │  tool result goes back to the model WITHOUT the approval link
                          └─ order + approvalUrl go to the browser, which shows "Approve and pay"
human ──GET──► approval λ      shows the priced lines and the total
human ──POST─► approval λ ──► CREATED→APPROVED ──► MONEI: create payment ──► INITIATED
                           └─ 303 to MONEI's hosted page; the human pays (SCA at the bank)
MONEI ──callback──► webhook λ ──verify signature──► SQS ──► consumer λ ──► CAPTURED / FAILED
                                                     └─ 5 failed receives ──► DLQ ──► alarm
browser ──POST /status──► chat λ ──invoke──► intent λ: status      (no model in between)
```

## Decisions

1. **The agent names products and quantities. It never names a price.** Unit prices, line totals, currency and the order total come from the server catalog. The `create_order` tool has no price field. A prompt injection can make the agent ask for something; it cannot change what that costs.
2. **The agent's role cannot create a payment.** Neither `chat`, `gateway` nor `intent` has access to the MONEI key. Only the approval page creates a payment.
3. **On the shop page the approval link never reaches the model.** `chat` strips it from every tool result (`withoutLink`) and sends it to the browser only. A link the model never saw cannot be leaked, rewritten or followed by it. MONEI's payment URL exists only as a redirect in the human's browser. Through the gateway the link does go to the agent; see the [comparison](agentcore-comparison.md).
4. **Two approvals, two owners.** Our page fixes what is being bought. Strong customer authentication happens at MONEI and the bank. This prototype does not authenticate the buyer on our side: the signed link is a bearer credential.
5. **GET shows, POST approves.** Mail scanners and link previews fetch URLs. A GET that approved would let them spend money.
6. **The state machine lives in the database.** Every status change is one conditional DynamoDB write (`status IN (...allowed)`). Two concurrent Approve clicks produce one payment, because only one write can move `CREATED → APPROVED`. The losing click is redirected to the same page, which links to the winner's payment.
7. **Idempotent intent creation.** The intent id is a hash of the entrance and an idempotency key, and the insert is conditional. A retried call returns the same order; the same key with a different cart is refused. On the shop page the key is built from the browser's request id, not chosen by the model. The gateway entrance gives this up on purpose (decision 23).
8. **The webhook authenticates, drops personal data and enqueues.** A slow or broken database cannot fail MONEI's callback. A queue outage returns 5xx so MONEI retries. Of the callback it keeps six fields (payment id, order id, status, amount, currency, result code); the payer's phone, email and IP never reach the queue or the DLQ.
9. **The signature is checked against the raw bytes**, never against re-serialised JSON. The fields are taken from the body only after it verified.
10. **The consumer trusts the event's signature, not its content.** It checks the paid amount and currency against the approved intent, and the payment id against the one we created. A mismatch is rejected to the DLQ and raises the alarm.
11. **Out-of-order and repeated events are safe.** A duplicate is acknowledged without a write. A late `FAILED` after `CAPTURED` is ignored. `CAPTURED` may follow `FAILED`, because the payer can retry on MONEI's page and money taken always wins.
12. **Money is integer cents everywhere.** No float touches an amount.
13. **Secrets are in SSM, created by hand.** Terraform knows parameter names, never values, so nothing secret is in state.
14. **The page asks the shop for the order status, not the assistant.** `POST /status` makes no model call: it costs nothing and the model cannot report a wrong status.
15. **The model's spend is capped twice.** At most 4 model calls per chat request, and 300 chat requests per day for everyone, counted in one conditional write. The access code keeps strangers out; the daily cap limits the bill if the link leaks.
16. **The page loads nothing from third parties.** Its Content-Security-Policy allows its own files and the Lambda URL only, and all server text is written with `textContent`. The access code travels after `#` in the link, which browsers do not send to the static host.
17. **A new order replaces the old one in the database, not only on the page.** `create_order` withdraws the order the page shows with one conditional write (`CREATED → WITHDRAWN`). The old approval link then shows "This order was replaced or removed" and cannot be approved. If the old order was approved a moment earlier, the write is refused and both orders stand: an approved order is never taken back from the agent's side.
18. **The customer's budget is checked by the shop, not by the model.** The model passes the budget it understood; `intent` refuses an order that costs more (`OVER_BUDGET`, with the real total), and the model retries smaller. The budget can only make the shop refuse. It cannot make anything cheaper.
19. **The model learns what is on the page from the shop.** The browser sends text turns only. Before each request `chat` reads the current order by id and puts its lines and status into the system prompt, so "add a cookie" changes that order and the model cannot be told a made-up one. Which order `clear_order` removes is also decided by `chat`, never named by the model.
20. **Every order belongs to the entrance it came through.** `chat` writes the owner `shop-page`; `gateway` writes the id of the gateway that AWS names in the Lambda context. Neither takes the owner from a model's arguments or from a browser. Reading, replacing and withdrawing are conditioned on the owner, and another entrance's order looks missing (`NOT_FOUND`). The owner is part of the intent id, so the same idempotency key at two entrances gives two orders.
21. **An approved order does not stay payable for a week.** MONEI keeps an unpaid payment open for 7 days by default (per its SDK types). The payment is created with `expireAt` 30 minutes ahead.
22. **The gateway function holds no secret and no order.** It has no public URL of its own and cannot read the intents table. It maps a tool name to an `intent` action, adds the owner, and counts orders.
23. **Behind a public entrance, the order id is the only credential.** The gateway does not say who is calling, so every outside agent is the same owner. The function therefore makes a random key for each `create_order`, and the id derived from it cannot be guessed. Whoever knows the id can read the order and cancel it while it is unapproved. The price of this: a repeated call makes a second unpaid order. That is harmless, because nothing is charged before a human approves and pays.
24. **The public entrance has its own, lower limits.** 20 EUR per order (the shop page allows 150), passed to `intent` as a limit the caller can lower but never raise. 20 `create_order` calls per UTC day for all outside agents together, counted in one conditional write. At most 2 copies of the function run at once (reserved concurrency); further calls are refused. Reading and cancelling are not counted.
25. **Order rows delete themselves after 30 days** (DynamoDB TTL), so a public entrance cannot grow the table without bound.
26. **Card numbers are cut out of the chat before the model call.** Payment happens on MONEI's page, so the model never needs one. Any run of 13 to 19 digits in any turn becomes `[card number removed]`. Conversations are not stored on the server, and logs hold ids, counts and statuses only (kept 7 days).
27. **The approval page names the payee and the total next to the button.** Seller, lines, total and "Approve and pay" are on one screen. The chat is labelled as an AI assistant from the first screen.

## Payment rules this design answers to

MONEI is a payment institution supervised by Banco de España, so a demo for it should show which rule each control serves. This is my reading as an engineer, not legal advice, and nothing here is a compliance claim.

| Rule | What it asks | Where it is in this repo |
|---|---|---|
| **PSD2 strong customer authentication, dynamic linking** (RTS 2018/389, Art. 5) | The payer sees the amount and the payee, and the authentication code is bound to both. | SCA is done by the payer's bank on MONEI's hosted page, not here. This code keeps the amount fixed from quote to payment and checks it again in the callback (decisions 1, 10), and shows the payee on the approval page (27). The approval link is not SCA (4). |
| **Who initiates the payment** | A payment the agent made alone would need a mandate or its own SCA arrangement with the issuer. | The agent only fills a basket. A human approves and pays, so this is an ordinary customer-initiated payment. No agent-only payment and no stored credentials: a deliberate boundary. |
| **PCI DSS** | Card data stays out of systems that are not certified for it. | The human is redirected to MONEI's hosted page; no card field exists here. The chat is the one place a card number could be typed, so it is masked before the model call and chat text is never logged (26). |
| **GDPR, data minimisation and storage limits** | Keep only the personal data you need, only as long as you need it. | Conversations stay in the browser. Logs hold ids and statuses for 7 days, order rows 30 days. The callback is cut to six fields before the queue (8). |
| **EU AI Act, Art. 50** | A person must be told they are talking to an AI system. | The chat panel says so before the first message. The gateway has no human on the other side. |
| **Consumer Rights Directive, Art. 8(2)** | Key order information directly before the order, and a button that says the order means paying. | Seller, lines and total sit next to "Approve and pay" (27). |

Left out on purpose, because this is a test-mode demo: a privacy notice and a data processing agreement for the two processors (AWS in the EU, Anthropic for the model), terms of sale, withdrawal information and an order confirmation to the buyer. PSD3 and the Payment Services Regulation were not yet adopted when this was written (December 2026) and do not address AI agents directly; DORA applies to MONEI as a payment institution, not to a merchant running this stack.

AWS's own wording for the buyer approval in AgentCore Payments is the same boundary this prototype has: the approval ["doesn't authenticate the buyer"](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/payments-buyer-approval.html), and the approval URL is a bearer credential.
