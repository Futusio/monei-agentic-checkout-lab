# AgentCore Payments and this prototype, step by step

The AWS side is drawn from the documentation and was not run: `CreatePaymentManager` is denied on my account.

The two diagrams share one grid, so the same step is at the same height in both.

![AgentCore Payments agentic checkout: the agent creates an intent, the merchant backend issues an approval URL, the buyer approves in an AWS widget, the backend initiates the payment at Stripe, PayPal or Amazon Pay](agentcore-checkout.svg)

![This prototype: an outside agent creates an order through AgentCore Gateway, the shop backend prices it and returns a signed approval link, the buyer approves, the backend creates a MONEI payment, MONEI calls back](monei-checkout.svg)

| Control point | AgentCore Payments (documented) | Here |
|---|---|---|
| Who sets the price | Cart built "from your own catalog and prices, not from model output" | `intent` prices every line from the server catalog. No tool has a price field |
| What the agent's role may do | Create, read and cancel a payment intent. Nothing that moves money | `chat` and `gateway` reach orders only by invoking `intent`. Neither can read the MONEI key |
| Who fixes the terms | A widget hosted by AWS. A signed mandate stays inside AgentCore | The shop's own page. The approval is one conditional write in DynamoDB |
| How long an approval lives | 15 minutes to initiate after approval | The link lives 15 minutes; the MONEI payment expires 30 minutes after approval |
| Where the PSP credential lives | AgentCore Identity | SSM Parameter Store, readable by the `approval` and `webhook` roles only |
| Where the buyer pays | The PSP's own frontend | MONEI's hosted page: Bizum or card, confirmed with the bank |
| How the backend learns the result | It asks AgentCore | MONEI's signed callback, through a queue |
| Payment providers | Stripe, PayPal, Amazon Pay | MONEI: Bizum and cards |

Where this prototype is weaker than what AWS documents:

- **The approval is self-attested.** The shop both shows the terms and records that they were approved. In AgentCore a third party does both.
- **An outside agent receives the approval link.** AWS's rule is that the agent never gets it. An agent that runs somewhere else has no other road to its human, so through the gateway the link is in the tool result. What then stands between the agent and the money is the payer's confirmation with their bank on MONEI's page. On the shop's own page the rule holds: the model never sees the link.
- **There is no buyer identity.** An order belongs to the entrance it came through, not to a person.
- **One payment step.** There is no separate authorize and capture.
