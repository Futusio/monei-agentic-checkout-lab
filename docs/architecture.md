# Architecture on AWS

![The prototype on AWS: the shop page and an outside agent both reach the intent function; the buyer approves on the approval page and pays at MONEI; the callback goes through the webhook, a queue and the consumer into the intents table](aws-architecture.svg)

```
shop page ──POST /chat──► chat λ ──► model ──create_order──┐
                                                           ├──invoke (IAM)──► intent λ ──► DynamoDB
outside agent ──MCP, no sign-in──► AgentCore Gateway ──► gateway λ ─┘

human ──► approval λ ──► MONEI hosted page ──callback──► webhook λ ──► SQS ──► consumer λ
```

Two entrances end in the same `intent` function. The shop page hosts its own assistant, which is the case AgentCore Payments was designed for. The gateway offers four MCP tools (`list_products`, `create_order`, `get_order`, `cancel_order`) to any agent that has its address, with tighter limits: 20 EUR per order and 20 orders a day.

Six functions, each with its own IAM role:

| Function | Caller | May touch |
|---|---|---|
| `chat` | the shop page, with a shared access code | invoke `intent`, usage counter, Anthropic key |
| `gateway` | AgentCore Gateway only (IAM) | invoke `intent`, usage counter |
| `intent` | `chat` and `gateway` (IAM, no public URL) | intents table, approval secret |
| `approval` | the human, with a signed link valid 15 minutes | intents table, approval secret, MONEI key |
| `webhook` | MONEI, with a signature over the raw body | send to SQS, MONEI key |
| `consumer` | SQS | intents table |

The full flow and the reasons behind it: [decisions.md](decisions.md).

## Layout

```
site/          the shop page: plain HTML, CSS and one script, no build step
src/domain/    pure functions: catalog, guardrail, state machine, token, reconcile, money, agent loop
src/lib/       thin wrappers: SSM, DynamoDB, MONEI, model, usage counter
src/handlers/  one file per Lambda
infra/         Terraform: one module per Lambda with its own role, plus the AgentCore gateway
test/          vitest; fixtures/ holds a real MONEI callback
scripts/       smoke test for the deployed stack
docs/          diagrams, all decisions, verification log, known gaps
```
