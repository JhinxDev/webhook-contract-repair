# Provenance and scope

A personal integration-reliability project, built with AI-assisted coding under the author's direction and testing. It grew from a nested-payload mapping repair into a small webhook receiver.

- All payloads, orders and addresses are synthetic (`.invalid` domains). No customer exports, live credentials or external services.
- Runtime dependencies: `@modelcontextprotocol/server` (the official MCP TypeScript SDK) and `zod`. SQLite, HTTP and the test runner are built into Node.js. The dashboard uses no libraries and loads nothing from other hosts.
- "Stripe-style" and "GitHub-style" name the signature schemes copied. The project is not affiliated with or tested against either company.
- Source and documentation are published under the [MIT License](LICENSE).
