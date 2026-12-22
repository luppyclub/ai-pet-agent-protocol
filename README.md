# AI Pet Agent Protocol (AIPAP)

**Status:** v0.1 draft · **License:** MIT · **Scope:** real-world pet care, no crypto

AI Pet Agent Protocol (AIPAP) is an open protocol for AI agents and AI assistants using MCP to find pet-care services, compare providers and prices, request bookings with human confirmation, and carry a portable pet care history between apps. [Luppy](https://luppy.club/), a marketplace of pet services and a club for pet owners, is its reference implementation.

Luppy MCP implements public provider discovery, offers, ratings, availability, and OAuth-authorized booking requests today. Portable care event logs, signed memory export, erasure receipts, and the AIPAP discovery document are `planned`. No wallet, token, blockchain, or payment rail is required.

## Why this exists

People ask assistants for real-world pet care: find a groomer, compare a walker, or request a Saturday appointment. AIPAP defines a common vocabulary and a path from an answer to an action without giving an agent unchecked control over money or personal data.

The protocol has three goals:

1. Reference a pet through scoped consent and an opaque identifier.
2. Request a booking while keeping confirmation with a human.
3. Make care history portable between hosts and providers.

## Components and implementation status

| Component | What it defines | Luppy status |
| --- | --- | --- |
| Pet Identity | Owner-scoped pet identifiers and an authorized pet profile | Partial: account tools return the user's own pets; the stricter public AIPAP profile is `planned` |
| Consent & Scopes | OAuth 2.1 with PKCE and revocable grants | Implemented with `mcp:read` / `mcp:write`; AIPAP-specific scopes and device flow are `planned` |
| Service Discovery | Provider, service, offer, city, rating, price, and availability | Implemented through Luppy MCP; `/.well-known/aipet.json` is `planned` |
| Booking | Idempotent request followed by business confirmation | Implemented through `create_deal`; portable AIPAP endpoints and hold semantics are `planned` |
| Care Event Log | Append-only signed care events | `planned` |
| Memory Export & Erasure | Signed JSON bundle and SHA-256 erasure receipt | `planned` |
| Pet Devices (profile 0.2 draft) | MQTT messages and safety rules for feeders, fountains, litter boxes, scales, and trackers | Reference [self-hosted gateway and virtual feeder simulator](cloud/README.md) and [MCP assistant demo](docs/DEMO.md). A [prototype feeder firmware](firmware/README.md) for ESPHome is not tested on hardware |

The normative target and the implementation boundary are documented in [SPEC.md](SPEC.md). The [device profile](docs/DEVICES.md) describes how pet devices work offline and stay within limits they enforce themselves; try it without hardware using the [self-hosted cloud and simulator](cloud/README.md) or the [10-minute MCP demo](docs/DEMO.md). [Why AIPAP has no token](docs/COMPARISON.md) explains the design choices.

## Who this is for

- AI assistant and agent developers integrating pet-care discovery and booking requests.
- Pet-care platforms that want shared provider, offer, availability, booking, and care-history models.
- MCP client developers looking for a working pet-care server and machine-readable JSON Schemas.

## Quick start with the implemented Luppy profile

1. Connect an MCP client that supports Streamable HTTP to the public catalog endpoint:
   `https://luppy.club/api/mcp`
2. Call `search_businesses`, `get_business`, `list_offerings`, or `get_availability`. These public tools do not require sign-in.
3. To act for a user, connect to `https://luppy.club/api/mcp/account` and complete the advertised OAuth flow. Account tools require `mcp:write`.
4. Before `create_deal`, show the user the provider, service, pet, dates, and notes and obtain confirmation. Success creates an `OFFERED` request; the business still has to accept or decline it.

Machine-readable discovery is available in the implemented [Luppy MCP manifest](https://luppy.club/.well-known/mcp.json). The [schemas](schemas/) use JSON Schema 2020-12. [Examples](examples/) contain fictional data and cover both implemented MCP operations and planned AIPAP objects.

## Example agent conversation

**User:** Find a groomer in Example City and check whether the first one has a slot next week.

**Assistant:** Calls `search_businesses` with `serviceType: "GROOMING"` and `city: "Example City"`, compares rating and starting price, then calls `get_business` and `list_offerings` for the selected provider.

**Assistant:** Calls `get_availability` and reports the returned local dates and times without treating a slot as booked.

**User:** Request the 10:00 appointment for my dog.

**Assistant:** After sign-in, calls `list_my_pets`, confirms the provider, offering, pet, and dates, then calls `create_deal` with a fresh `idempotencyKey`. It explains that the request is `OFFERED` until the business responds.

See [examples/send-request.json](examples/send-request.json) for the implemented booking request and [examples/planned/booking.json](examples/planned/booking.json) for the planned portable AIPAP booking shape.

## Design rules

1. **Money needs a human.** An agent may create a booking request, not accept a charge. Luppy does not process booking payments; the user pays the business directly.
2. **Minimize personal data.** Public Luppy tools do not expose owner names, contact details, street addresses, or coordinates. Stricter band-level pet profiles are `planned`.
3. **Portable by default.** Signed care-history export is a protocol goal and is `planned` in the reference implementation.
4. **Delete means delete.** SHA-256 erasure receipts are `planned`.
5. **No financial instruments.** Points and levels carry no monetary claim, transfer, or redemption path.

## Conformance levels

L1–L4 are the planned AIPAP conformance model, not a claim about the current Luppy deployment:

- **L1 Discovery** — publish `.well-known/aipet.json` and expose offers.
- **L2 Booking** — support the request/confirm handshake with idempotency.
- **L3 Events** — emit signed care events and accept provider confirmations.
- **L4 Portability** — support signed export and erasure receipts.

A host must list only levels it actually implements. Luppy's currently callable tools are listed in [SPEC.md](SPEC.md#6-complete-luppy-mcp-tool-catalog).

## Reference implementation and links

- Website: [Luppy](https://luppy.club/)
- Implementation: [Luppy MCP documentation](https://luppy.club/developers/mcp)
- Protocol transport: [Model Context Protocol](https://modelcontextprotocol.io/)
- Public MCP endpoint: `https://luppy.club/api/mcp`
- Account MCP endpoint: `https://luppy.club/api/mcp/account`

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for proposed changes and local validation. Citation metadata is in [CITATION.cff](CITATION.cff). Do not send secrets or personal data in issues.

This project is available under the [MIT License](LICENSE).
