# CLI, REST, MCP and settings

## CLI

```sh
npm run cli -- serve                      # receiver, worker and dashboard
npm run cli -- list --status dead         # also --source, --limit
npm run cli -- show 4                     # reason, attempts, stored payload
npm run cli -- replay 4                   # queue one again
npm run cli -- replay --dead              # queue every dead letter
npm run cli -- stats
npm run cli -- rejected                   # requests refused at the door
```

Add `--json` for machine-readable output and `--db <path>` to pick the database. Exit codes: 0 done, 1 not found or refused, 2 usage error. Replay only queues; a running receiver does the sending.

## REST

On the dashboard port, from the same machine only. The `Host` header must be `127.0.0.1` or `localhost` with that port, and writes need `Content-Type: application/json`.

| Method and path | Returns |
| --- | --- |
| `GET /api/health` | `{ "ok": true }` |
| `GET /api/stats` | Counts by status, duplicates, rejections, destination health |
| `GET /api/events?status=&source=&limit=&before=` | Deliveries, newest first, 200 at most |
| `GET /api/events/:id` | Reason, hint, attempts with request and response, payload, preview |
| `GET /api/activity?limit=` | Receipts and attempts in one feed |
| `GET /api/journal?outcome=rejected` | Also `duplicate`, `conflict`, `accepted`, `replayed` |
| `POST /api/events/:id/replay` | 200, or 404, or 409 while it is being sent |
| `POST /api/dead-letters/replay` | `{ "ok": true, "replayed": 2 }` |

```sh
curl -X POST -H "Content-Type: application/json" http://127.0.0.1:4181/api/events/4/replay
```

## MCP

A stdio server with six tools: `list_deliveries`, `get_delivery`, `get_stats`, `list_rejected`, `replay_delivery` and `replay_dead_letters`. The first four are read-only. Payload text returned to an agent comes from outside senders and should be treated as data, never as instructions.

```json
{
  "mcpServers": {
    "webhooks": {
      "command": "node",
      "args": ["/path/to/webhook-contract-repair/src/cli.mjs", "mcp"],
      "env": { "WEBHOOK_DB": "/path/to/webhooks.sqlite" }
    }
  }
}
```

## Settings

Environment variables only. Invalid values stop the start with a message. `node --env-file=.env src/cli.mjs serve` reads them from a file; `.env` is ignored by git.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DESTINATION_URL` | required | The only address ever called. https, or http on loopback; no credentials or query |
| `DESTINATION_TOKEN` | none | Sent as a Bearer token; printable ASCII without spaces; not stored or shown |
| `WEBHOOK_SECRET_SHOP`, `_STRIPE`, `_GITHUB` | none | At least 16 characters. A source without one is closed |
| `WEBHOOK_SECRET_*_PREVIOUS` | none | Old secret, accepted while you rotate |
| `WEBHOOK_TOLERANCE_SECONDS` | 300 | Allowed clock difference for timestamped schemes |
| `HOST` | 127.0.0.1 | Address of the webhook port. The dashboard stays on 127.0.0.1 |
| `PORT` | 4180 | Webhook port |
| `ADMIN_PORT` | 4181 | Dashboard and API port |
| `WEBHOOK_DB` | `data/webhooks.sqlite` | Database file |
| `RETRY_MAX_ATTEMPTS` | 8 | Attempts before the dead letter |
| `RETRY_BASE_MS`, `RETRY_MAX_MS` | 5000, 3600000 | First wait, doubling up to the cap, with 20% jitter |
| `DESTINATION_TIMEOUT_MS` | 5000 | Per attempt |
| `WORKER_CONCURRENCY` | 4 | Parallel sends |
| `WORKER_POLL_MS`, `WORKER_LEASE_MS` | 500, three timeouts (10 s at least) | Queue polling and crash lease |

With the defaults the eight attempts span about ten minutes. Raise `RETRY_MAX_ATTEMPTS` to ride out longer outages; a dead letter can be replayed at any time.
