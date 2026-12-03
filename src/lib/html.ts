import type { APIGatewayProxyResultV2 } from 'aws-lambda'

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!)

// One centred card. Inline: the page must not load anything from another origin.
const CSS = `*{box-sizing:border-box}
body{font:16px system-ui;color:#18181b;background:#f4f4f5;margin:0;min-height:100vh;display:grid;place-items:center}
main{background:#fff;border:1px solid #d4d4d8;border-radius:12px;padding:2rem;width:min(26rem,calc(100vw - 2rem))}
h1{font-size:1.25rem;margin:0}
.payee{margin:.75rem 0 0;font-size:.875rem;color:#71717a}
.total{font-size:2rem;font-weight:600;margin:0 0 1rem}
table{width:100%;border-collapse:collapse;margin-bottom:1rem;font-size:.875rem}
td{padding:.25rem 0}
td:last-child{text-align:right;font-variant-numeric:tabular-nums}
dl{display:grid;grid-template-columns:auto 1fr;gap:.5rem 1rem;margin:0;padding-top:1rem;font-size:.875rem;
  border-top:1px solid #e4e4e7}
dt{color:#71717a}
dd{margin:0;text-align:right;overflow-wrap:anywhere}
button,a.pay{display:block;font:inherit;width:100%;margin-top:1.5rem;padding:.75rem;border:0;border-radius:8px;
  background:#18181b;color:#fff;text-align:center;text-decoration:none;cursor:pointer}
.note{margin:1rem 0 0;font-size:.75rem;color:#71717a;text-align:center}`

// body is trusted markup built by the caller; every dynamic value in it must go through escape().
// reloadSeconds makes the browser fetch the page again, for a status that is about to change.
export const page = (statusCode: number, body: string, reloadSeconds?: number): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', // the approval token is in the URL: keep it out of Referer headers
    ...(reloadSeconds ? { refresh: String(reloadSeconds) } : {}),
  },
  body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approve purchase</title><style>${CSS}</style><main>${body}</main>`,
})
