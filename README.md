# AI Pet Agent Protocol

An open protocol for AI assistants that help people find pet-care providers, compare services and prices, check availability, and send booking requests.

Version 0.1 is derived from the working [Luppy MCP](https://luppy.club/developers/mcp) implementation. It documents behavior that exists in code and labels future additions as `planned`.

## Who this is for

- AI assistant and agent developers integrating pet-care discovery and booking requests.
- Pet-care platforms that want a shared vocabulary for providers, offers, availability, and bookings.
- MCP client developers looking for a concrete pet-care server and machine-readable schemas.

The protocol uses the [Model Context Protocol](https://modelcontextprotocol.io/) for tool discovery and invocation. Its entities and operation names are transport-neutral; the specification maps each one to the corresponding Luppy MCP tool.

## Quick start

1. Read [SPEC.md](SPEC.md) for the entities, operations, errors, and versioning rules.
2. Connect an MCP client that supports Streamable HTTP to the public catalog endpoint:
   `https://luppy.club/api/mcp`
3. Call `search_businesses`, `get_business`, `list_offerings`, or `get_availability`. These public tools do not require sign-in.
4. To act for a user, connect to `https://luppy.club/api/mcp/account` and complete the advertised OAuth flow. Account tools require the `mcp:write` scope.
5. Before `create_deal`, show the user the provider, service, pet, dates, and notes and obtain confirmation. A successful call creates an `OFFERED` request; the business still has to accept or decline it.

Machine-readable discovery is available in the [Luppy MCP manifest](https://luppy.club/.well-known/mcp.json). The [schemas](schemas/) use JSON Schema 2020-12, and [examples](examples/) contain only fictional data.

## Example agent conversation

**User:** Find a groomer in Example City and check whether the first one has a slot next week.

**Assistant:** Calls `search_businesses` with `serviceType: "GROOMING"` and `city: "Example City"`, compares rating and starting price, then calls `get_business` and `list_offerings` for the selected provider.

**Assistant:** Calls `get_availability` for the provider and selected service. It reports the returned local dates and times without treating a slot as booked.

**User:** Request the 10:00 appointment for my dog.

**Assistant:** After the user signs in, calls `list_my_pets`, confirms the provider, offering, pet, and dates, then calls `create_deal` with a fresh `idempotencyKey`. It explains that the request is `OFFERED` until the business responds.

See [examples/send-request.json](examples/send-request.json) for a fictional request and response.

## Current scope

The public catalog exposes business profiles, active offerings, ratings, starting prices, cities, and open appointment slots. The account endpoint adds the user's pets, booking requests, listed-price quotes, cancellation, messages, and finished-booking records.

Luppy does not process booking payments. The user pays the business directly, and the business confirms the final price when accepting a request. Public tools do not expose owner names, contact details, street addresses, or coordinates.

Standalone `Location` and `ReviewSummary` objects are `planned`; version 0.1 exposes a provider's city, rating, and review count as described in the specification.

## Reference implementation

- Implementation: [Luppy MCP documentation](https://luppy.club/developers/mcp)
- Website: [Luppy](https://luppy.club/)
- Public MCP endpoint: `https://luppy.club/api/mcp`
- Account MCP endpoint: `https://luppy.club/api/mcp/account`

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for proposed changes and local validation. Citation metadata is in [CITATION.cff](CITATION.cff).

This project is available under the [MIT License](LICENSE).
