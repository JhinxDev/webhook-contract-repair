# Security

A portfolio project on synthetic data. Review it against your own requirements before it handles real orders.

## What protects what

| Surface | Protection |
| --- | --- |
| Webhook port | Only `/hooks/:source`. HMAC-SHA256 over the raw bytes, compared in constant time, before parsing or storing. Time window on timestamped schemes. 64 KiB and depth limits |
| Source without a secret | Closed, and indistinguishable from an unknown one |
| Dashboard and API | Second port bound to `127.0.0.1`. `Host` checked against DNS rebinding; writes need a JSON content type and a matching `Origin`. Strict Content Security Policy |
| Outgoing requests | One operator-set destination, https unless loopback, redirects refused, bounded by a timeout |
| Secrets | From the environment only. The destination token is redacted from stored responses, and a response where a plain or backslash-escaped form of it remains is withheld. Other encodings, such as URL, HTML or Base64, are not detected |
| Display | Payload text is never turned into markup; control characters are stripped from terminal output |
| Refused requests | Metadata only, and only the newest 500 |

## What is left to you

TLS, rate limiting, monitoring, retention of stored payloads (they are the originals and may hold personal data), file permissions and backups for the database, and a login if anyone but you should reach the dashboard. Anyone who can use this machine can read the database and use the dashboard.

## Reporting

Open an issue with steps on synthetic data. Do not post real credentials or customer records.
