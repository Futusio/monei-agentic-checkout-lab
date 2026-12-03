# Run it yourself

Requires Node 22+, Terraform 1.10+, AWS credentials, a MONEI test API key and an Anthropic API key. The region needs AgentCore Gateway (the stack uses `eu-north-1`).

```
aws ssm put-parameter --name /monei-lab/monei-api-key   --type SecureString --value 'pk_test_...'
aws ssm put-parameter --name /monei-lab/approval-secret --type SecureString --value "$(openssl rand -hex 32)"
aws ssm put-parameter --name /monei-lab/anthropic-key   --type SecureString --value 'sk-ant-...'
aws ssm put-parameter --name /monei-lab/access-code     --type SecureString --value "$(openssl rand -hex 12)"

npm ci
npm run check                 # types + unit tests
npm run build                 # dist/<function>/index.js
terraform -chdir=infra init   # infra/versions.tf points the state at my S3 bucket; change it first
terraform -chdir=infra apply
npm run smoke                 # against the deployed stack, both entrances, no model involved
```

The shop page is static. Put the `chat_url` output into `site/config.js`, serve `site/` from one of the origins in the `site_origins` variable, and open it with the access code after `#`:

```
python3 -m http.server 8421 --directory site
# http://localhost:8421/#<access code>
```

## Connect your own agent

The `gateway_url` output is an MCP server over HTTP (Streamable HTTP) with no authentication.

- **Claude Code:** `claude mcp add --transport http corner-coffee <gateway_url>`. Tested.
- **Claude (web, desktop):** Settings → Connectors → Add custom connector, paste the address, no sign-in. Not tested here.
- **ChatGPT:** developer mode → add a custom MCP server, authentication "None". Not tested here.

The agent receives `approvalUrl` in the tool result and should pass it to its human.
