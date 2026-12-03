# Agentic checkout with MONEI as the PSP

A prototype that answers one question: **what does AWS AgentCore Payments' agentic checkout look like when the payment provider is MONEI?**

AWS shipped agentic checkout in November 2026 with connectors for Stripe, PayPal and Amazon Pay. The connector type is a closed list in the API, so a merchant who wants Bizum cannot plug MONEI in. This repo rebuilds the same control points on AWS Lambda with MONEI where the connector would be, and uses **AgentCore Gateway** as a public MCP entrance for agents the shop does not host. It runs in MONEI test mode; orders were paid end to end with Bizum and with a card.

It is a learning prototype, not production code. It was written with Claude Code; I reviewed and can explain the decisions below.

**Try it.** Add this address to Claude, Claude Code or ChatGPT as an MCP server with no sign-in, and ask for "something sweet to go with coffee, under 4 EUR" ([how to connect](#connect-your-own-agent)):

```
https://monei-lab-shop-98jpuimaox.gateway.bedrock-agentcore.eu-north-1.amazonaws.com/mcp
```

The agent gets a priced order and an approval link. Open the link, approve, and pay with Bizum test phone `+34500000000` (totals under 5 EUR are approved). No real money moves.

**What is not claimed.** This is not an integration with AgentCore Payments: on my AWS account `CreatePaymentManager` returns `AccessDeniedException` (account security restrictions, a support case is open), so the AWS side below is drawn from the documentation and was not run. Of the AgentCore services, only Gateway is really in the path.

## AgentCore Payments and this prototype, step by step

AWS built this for a merchant's own agent: "Shopping agents on merchants' websites and apps already help buyers find products", and the service adds checkout to them. In this repo that case is the shop page with its assistant. The second diagram shows the harder entrance, an agent the shop does not host, because that is where the prototype goes beyond what AWS documents.

The two diagrams share one grid, so the same step is at the same height in both.

![AgentCore Payments agentic checkout: the agent creates an intent, the merchant backend issues an approval URL, the buyer approves in an AWS widget, the backend initiates the payment at Stripe, PayPal or Amazon Pay](docs/agentcore-checkout.svg)

![This prototype: an outside agent creates an order through AgentCore Gateway, the shop backend prices it and returns a signed approval link, the buyer approves, the backend creates a MONEI payment, MONEI calls back](docs/monei-checkout.svg)

| Control point | AgentCore Payments (documented) | Here |
|---|---|---|
| Who sets the price | Cart built "from your own catalog and prices, not from model output" | `intent` prices every line from the server catalog. No tool has a price field |
| What the agent's role may do | Create, read and cancel a payment intent. Nothing that moves money | `chat` and `gateway` reach orders only by invoking `intent`. Neither can read the MONEI key |
| Who fixes the terms | A widget hosted by AWS. A signed mandate per intent version stays inside AgentCore | The shop's own page. The approval is one conditional write in DynamoDB |
| How long an approval lives | 15 minutes to initiate after approval | The link lives 15 minutes; the MONEI payment expires 30 minutes after approval |
| Where the PSP credential lives | AgentCore Identity | SSM Parameter Store, readable by the `approval` and `webhook` roles only |
| Where the buyer pays | The PSP's own frontend | MONEI's hosted page: Bizum or card, confirmed with the bank |
| How the backend learns what happened | It asks AgentCore. For the approval: "There's no server callback" | MONEI's signed callback, through a queue |
| Payment providers | Stripe, PayPal, Amazon Pay | MONEI: Bizum and cards |

Where this prototype is weaker than what AWS documents:

- **The approval is self-attested.** The shop both shows the terms and records that they were approved. In AgentCore a third party does both, and neither the page nor the agent can change what the buyer sees.
- **An outside agent receives the approval link.** AWS's rule is that the agent never gets it. An agent that runs somewhere else has no other road to its human, so through the gateway the link is in the tool result. An agent with an HTTP tool could open it and approve. What then stands between the agent and the money is the payer's confirmation with their bank on MONEI's page. On the shop's own page the rule holds: the model never sees the link.
- **There is no buyer identity.** AgentCore binds every call to a user ID. Here an order belongs to the entrance it came through, not to a person.
- **One payment step.** There is no separate authorize and capture.

AWS says of its own approval that it "doesn't authenticate the buyer" and "doesn't prove that a person approved". Strong customer authentication stays with the PSP in both designs.

## Two entrances, one backend

```
shop page ──POST /chat──► chat λ ──► model ──create_order──┐
                                                           ├──invoke (IAM)──► intent λ ──► DynamoDB
outside agent ──MCP, no sign-in──► AgentCore Gateway ──► gateway λ ─┘
```

- **The shop page** hosts its own assistant. This is the case AgentCore Payments was designed for. A customer types what they want, the model calls `create_order`, and the page shows the priced order with one button: "Approve and pay". The page has no cart buttons: the assistant is the only way to order.
- **AgentCore Gateway** speaks MCP to any agent that has its address: the gateway is public and asks for no credentials (authorizer `NONE`). It offers four tools: `list_products`, `create_order`, `get_order`, `cancel_order`. This entrance has tighter limits than the shop page: 20 EUR per order, 20 orders a day for all callers together, and 2 calls at a time.

Both end in the same `intent` function, and from the approval on the path is the same.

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

Six functions, each with its own IAM role:

| Function | Caller | Credential | May touch |
|---|---|---|---|
| `chat` | the shop page | shared access code (header) | invoke `intent`, usage counter, Anthropic key, access code |
| `gateway` | AgentCore Gateway, for anyone who has its address | IAM: only the gateway's role may invoke this function. The gateway itself asks its callers for nothing | invoke `intent`, usage counter |
| `intent` | `chat` and `gateway` | IAM (`lambda:InvokeFunction`), no public URL | put/get/update intent, approval secret |
| `approval` | the human | signed link, 15 minutes | get/update intent, approval secret, MONEI key |
| `webhook` | MONEI | signature over the raw body | send to SQS, MONEI key |
| `consumer` | SQS | none | get/update intent |

`chat` and `gateway` have no access to the intents table, the queue or the MONEI key. The only table either can write is the usage counter. They reach orders only through `intent`.

## Decisions

1. **The agent names products and quantities. It never names a price.** Unit prices, line totals, currency and the order total come from the server catalog. The `create_order` tool has no price field. A prompt injection can make the agent ask for something; it cannot change what that costs.
2. **The agent's role cannot create a payment.** Neither `chat`, `gateway` nor `intent` has access to the MONEI key. Only the approval page creates a payment.
3. **On the shop page the approval link never reaches the model.** `chat` strips it from every tool result (`withoutLink`) and sends it to the browser only. A link the model never saw cannot be leaked, rewritten or followed by it. MONEI's payment URL exists only as a redirect in the human's browser. Through the gateway the link does go to the agent; see the comparison above.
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

## Verified against the live stack (MONEI test mode)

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

## Tests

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

## Known gaps

- **AgentCore Payments is not in the path** (see the top of this file), and the approval is self-attested.
- **The gateway tools are a private dialect.** An agent finds them only if someone gives it the gateway URL. The standard road for outside agents is UCP, and MONEI has a UCP payment handler; this prototype does not implement UCP.
- **The gateway entrance is public and its callers are anonymous.** Anyone with the address can create test orders until the day's 20 are spent, and then nobody else can order that day. This is acceptable for a demo in MONEI test mode only. A real entrance needs caller identity: the gateway's JWT authorizer with an identity provider, or OAuth in front.
- **Every agent behind the gateway is one owner.** An order is protected by its unguessable id, not by who asks. An agent that leaks the id lets another caller read the order or cancel it before approval.
- **The limits do not cap the gateway's own bill.** AgentCore Gateway charges per call before the function runs, so the daily count limits orders, not requests. Nothing throttles `tools/list`.
- **No sweeper.** An intent stays `APPROVED` or `INITIATED` forever if the Lambda dies mid-approval, if the payer abandons the page (MONEI does not call back on expiry), or if a callback never arrives after the payer paid. The last case is the serious one: MONEI holds the money and we do not know. Production needs a scheduled job that asks MONEI for the status of old open intents. Until then an abandoned approval page also keeps reloading itself.
- **Refunds are not modelled.** A `REFUNDED` event is rejected to the DLQ for a human; the intent stays `CAPTURED`.
- **Lost response on payment creation.** MONEI's create call has no idempotency key. If MONEI creates the payment but the response is lost, the intent is closed as `FAILED` and the payment is orphaned. Nobody holds its URL, so it cannot be paid, and it expires after 30 minutes.
- **The payment id is checked only once it is stored.** A callback may outrun the write of `INITIATED`, so an `APPROVED` intent accepts a signed event matched by order id and amount alone. Only MONEI can sign one, and only `approval` creates payments with that order id.
- **The gateway's role trusts AgentCore by account, not by gateway.** The trust policy has `aws:SourceAccount` and no `aws:SourceArn`, so any gateway in this account could take the role.
- **No timestamp window on the signature.** MONEI's SDK does not check the age of `t`, so an old signed event can be replayed. Here a replay changes nothing (decision 11). A window is not trivial either: per MONEI's docs a payment callback is signed once, so a retry hours later carries the original `t`.
- **The webhook function holds the full API key** only to verify signatures (`v1`). Per MONEI's docs, a payment created with a scoped API key is signed with that key's separate signing secret (`v2`). That is the fix: a scoped key for the approval function, and only its signing secret for the webhook. Not done and not tested here.
- **No buyer authentication.** The access code is one shared secret for every visitor, and the approval link is a bearer credential (decision 4). Anyone with the code and an intent id can read that order's status, and withdraw it while it is unapproved. A real shop needs a customer session.
- **The conversation is supplied by the browser.** A visitor can send made-up assistant turns. It affects only their own chat: prices and limits are enforced by `intent`, not by the conversation.
- **The model can still order the wrong thing.** A confused or injected model can create an order the customer did not ask for, or replace a good one. The customer sees the priced lines before approving; nothing else stops it.
- **The budget check depends on the model passing the budget.** If the model forgets the budget, or misreads the amount, nothing compares the order with what the customer said. A stricter design would have the customer set the cap outside the conversation.
- **No rate limiting or WAF** in front of the three public Function URLs or the gateway, beyond the daily counts on chat requests and gateway orders. CORS is not access control.
- **The catalog is 15 hard-coded products**, and the limits (20 of one product, 150 EUR per order) are constants, not a per-user policy.
- **Secrets are cached for 5 minutes** per warm Lambda. After a MONEI key rotation, callbacks get `401` for up to that long; I have not confirmed that MONEI retries a `401`.
- **An unpaid order stays open until its row is deleted, and an idempotency key is spent for good.** A retried create issues a fresh 15-minute link for an intent still `CREATED`, at the price fixed at creation. A key whose intent ended `FAILED` returns that dead intent; a new purchase needs a new key.
- **Operations are minimal.** The alarm notifies once, on the first message in the DLQ, and has no subscriber unless `alert_email` is set. There is no alarm on the age of the main queue, and the table has no point-in-time recovery.

## Run it

Requires Node 22+, Terraform 1.10+, AWS credentials, a MONEI test API key and an Anthropic API key. The region needs AgentCore Gateway (the stack uses `eu-north-1`).

```
aws ssm put-parameter --name /monei-lab/monei-api-key   --type SecureString --value 'pk_test_...'
aws ssm put-parameter --name /monei-lab/approval-secret --type SecureString --value "$(openssl rand -hex 32)"
aws ssm put-parameter --name /monei-lab/anthropic-key   --type SecureString --value 'sk-ant-...'
aws ssm put-parameter --name /monei-lab/access-code     --type SecureString --value "$(openssl rand -hex 12)"

npm ci
npm run check                 # types + unit tests
npm run build                 # dist/<function>/index.js
terraform -chdir=infra init
terraform -chdir=infra apply
npm run smoke                 # against the deployed stack, both entrances, no model involved
```

The shop page is static. Put the `chat_url` output into `site/config.js`, serve `site/` from one of the origins in the `site_origins` variable, and open it with the access code after `#`. This repo's copy is published by `.github/workflows/pages.yml` at <https://futusio.github.io/monei-agentic-checkout-lab/>; the code is not in the repo, ask me for it. Locally:

```
python3 -m http.server 8421 --directory site
# http://localhost:8421/#<access code>
```

In test mode pay with MONEI's test card or with Bizum (phone `+34500000000`, totals under 5 EUR are approved). Both are shown at the bottom of the page.

`infra/versions.tf` points the Terraform state at my own S3 bucket; change it before `init`.

## Connect your own agent

The `gateway_url` output is an MCP server over HTTP (Streamable HTTP) with no authentication. `scripts/smoke.mjs` shows the raw calls.

- **Claude Code:** `claude mcp add --transport http corner-coffee <gateway_url>`. Tested.
- **Claude (web, desktop):** Settings → Connectors → Add custom connector, paste the address, no sign-in. Not tested here.
- **ChatGPT:** developer mode → add a custom MCP server, authentication "None". Not tested here; ChatGPT asks for confirmation before each call, because the gateway cannot mark a tool as read-only.

The agent receives `approvalUrl` in the tool result and should pass it to its human. An agent with a browser or an HTTP tool could open the link and approve by itself. What then stands between it and the money is the payer's confirmation with their bank on MONEI's page.

## Layout

```
site/          the shop page: plain HTML, CSS and one script, no build step
src/domain/    pure functions: catalog, guardrail, state machine, token, reconcile, money, agent loop
src/lib/       thin wrappers: config (SSM), store (DynamoDB), monei, model, backend (invoke intent), usage, html
src/handlers/  one file per Lambda
infra/         Terraform; modules/fn = one Lambda with its own role and log group; the AgentCore gateway
test/          vitest; fixtures/ holds a real MONEI callback
scripts/       smoke test for the deployed stack
docs/          the two diagrams above
```

## License

MIT, see [LICENSE](LICENSE).
