# Contributing

Propose changes through an issue or pull request. Keep the specification aligned with the public Luppy MCP implementation in `luppyclub/luppy_pwa` (`src/lib/mcp/manifest.ts`, `src/lib/mcp/server.ts`, and `src/lib/mcp/tools/`).

- Describe behavior that exists in the implementation as `implemented`; label proposed behavior `planned`.
- Preserve existing tool names and parameter semantics unless a versioned change is justified.
- Update the relevant JSON Schema and fictional example with every operation change.
- Do not include credentials, private URLs, real customer data, or real addresses.
- Use JSON Schema 2020-12 and keep relative `$ref` links working.

Run the local checks with Node.js 22 or later:

```sh
npm ci
npm run validate
npm run check:links
```

`npm run validate` compiles every schema, validates each example, and checks that the invalid device commands are refused. `npm run check:links` checks local targets and external links in `README.md`.

Firmware changes also need `./firmware/tests/run.sh`, see [firmware/README.md](firmware/README.md#tests).
