# AIPAP Specification — v0.1

Status: Draft

Protocol version: `0.1`

Implementation baseline: Luppy MCP server `0.2.0`, reviewed on 2026-12-16

Normative keywords: MUST, SHOULD, MAY (RFC 2119). **implemented** means verified in the Luppy baseline; **planned** is target design and MUST NOT be presented as callable; **optional** is an implementation choice.

# Part I — Implemented Luppy MCP profile

## 1. Scope and actors

The implemented profile covers public pet-care discovery, provider profiles, offers, ratings, availability, OAuth-authorized pets, booking requests, cancellation, messages, price quotes, and finished-booking records. Payments, veterinary diagnosis, marketplace ranking, digital assets, wallets, and on-chain settlement are outside scope.

| Actor | Role |
| --- | --- |
| Owner | Human who grants consent and owns pets and bookings |
| Agent | Software acting with scoped consent |
| Client | App or assistant runtime hosting the Agent |
| Provider | Business delivering pet care |
| Host | Luppy, storing identity, consent, catalog, and bookings |
| Registry | Optional directory of Hosts and Providers |

Implementation source of truth: `src/lib/mcp/manifest.ts`, `src/lib/mcp/server.ts`, and `src/lib/mcp/tools/{search-businesses,read-tools,account-tools,shared}.ts` in `luppyclub/luppy_pwa`.

## 2. Transport, authentication, and limits

| Endpoint | Authentication | Implemented tools |
| --- | --- | --- |
| `https://luppy.club/api/mcp` | None | Five public catalog tools with `mcp:read` |
| `https://luppy.club/api/mcp/account` | OAuth 2 access token | Catalog plus account tools when `mcp:write` is granted |

Both endpoints use stateless MCP Streamable HTTP with JSON responses and require `POST`. Account authorization uses OAuth 2.1 with PKCE and advertises authorization-server and protected-resource metadata. Grants are revocable, and account calls are audited.

Only `mcp:read` and `mcp:write` exist. All account tools require `mcp:write`, including read-only pet and booking lookups. A missing, invalid, expired, or revoked token receives HTTP 401 and `WWW-Authenticate`.

Public calls are limited to 60 requests per minute per IP. Account calls are limited to 120 requests per minute per OAuth grant. Rate-limit responses include `Retry-After` when available.

## 3. Implemented discovery

Luppy publishes `GET https://luppy.club/.well-known/mcp.json`. It lists the public and account endpoints, transport, authentication, scopes, tools, and sign-in requirements. The MCP server reports implementation version `0.2.0`.

Luppy does not publish `/.well-known/aipet.json`, expose `/aipap/*` endpoints, or claim an AIPAP conformance level.

## 4. Implemented entities

### 4.1 Provider

Schema: `schemas/provider.schema.json`.

| Field | Type | Presence and meaning |
| --- | --- | --- |
| `id` | string | Opaque provider identifier |
| `name` | string | Always |
| `bio` | string or null | Full provider response only |
| `city` | string or null | Only public location attribute |
| `rating` | number | Aggregate rating, default 0 |
| `reviewCount` | integer | Aggregate count, default 0 |
| `isVerified` | boolean | Full provider response only |
| `priceFrom` | number or null | Cheapest active offer price |
| `currency` | string | Defaults to `USD` when unset |
| `url` | string | Public provider page |
| `offerings` | Offer[] | Full provider response only |

Search results omit `bio`, `isVerified`, and `offerings`.

### 4.2 Service and Offer

`Service` is a classification, not a standalone lookup. Schema: `schemas/service.schema.json`.

Implemented `ServiceType` values: `SITTING`, `GROOMING`, `WALKING`, `TRANSFER`, `DAY_CARE`, `TRAINING`, `BOARDING`, `VET`, `PHOTOGRAPHY`, `SHELTER`, `BREEDER`, `INSURANCE`, `SPA`.

The implementation calls an Offer an `offering` or `serviceOffering`. Schema: `schemas/offer.schema.json`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Opaque offer identifier |
| `serviceType` | ServiceType | Service classification |
| `title`, `description` | string or null | Public text |
| `durationMin` | number | Duration in minutes |
| `priceFrom` | number or null | Lowest listed category or size price |
| `currency` | string | Offer or provider currency |
| `isBookable` | boolean | Whether the active offer is bookable |

### 4.3 Location and ReviewSummary

`Location` (`schemas/location.schema.json`) has only nullable `city`; a standalone result is `planned`. Public MCP responses exclude owner identity, contact details, street addresses, and coordinates.

`ReviewSummary` (`schemas/review-summary.schema.json`) consists of `rating` and `reviewCount`, currently flattened into Provider. A standalone result and review-text listing are `planned`.

### 4.4 Request / Booking

The implementation names this entity `Deal`. Schema: `schemas/booking.schema.json`.

| Field group | Fields |
| --- | --- |
| Identity and state | `id`, `status`, `createdAt`, `viaAssistant` |
| Time and price | `startDate`, `endDate`, nullable `price`, `currency` |
| Relations | `pet`, `business`, nullable `service`, `url` |
| Notes | nullable `notes` |

Implemented statuses: `OFFERED`, `ACCEPTED`, `IN_PROCESS`, `DONE`, `CLOSED`, `CANCELLED`, `DECLINED`, `EXPIRED`, `MISSED`.

`OFFERED` awaits the business; `ACCEPTED` means the business confirmed. Payment is direct between user and business. A receipt is a finished-booking record, not a payment or tax receipt.

### 4.5 Slot and Pet

An availability Slot contains `id`, local calendar `date`, `startTime`, `endTime`, `serviceType`, and nullable `price`; see `schemas/get-availability.schema.json`.

`list_my_pets` returns only the signed-in user's pets, at most 50, with `id`, `name`, `category`, `gender`, nullable `size`, nullable `breed`, and nullable `birthDate`. Current authorized responses therefore include names and birth dates. `add_pet` also accepts exact `weightKg` and free-text `about`; these do not satisfy the stricter planned AIPAP public profile in Part II.

Implemented pet vocabularies:

- `category`: `DOG`, `CAT`, `BIRD`, `FISH`, `REPTILE`, `RABBIT`, `FERRET`, `GUINEA_PIG`, `UNGULATE`, `OTHER`.
- `gender`: `MALE`, `FEMALE`, `UNKNOWN`.
- `size`: `XS`, `S`, `M`, `L`, `XL`, `XXL`.

## 5. Core operations

Four transport-neutral aliases map to implemented MCP tools. They are documentation identifiers, not extra MCP methods. Examples show input and successful `structuredContent`, not the JSON-RPC envelope.

| Operation | MCP tool | Access | Result |
| --- | --- | --- | --- |
| `search` | `search_businesses` | Public | Provider summaries ordered by rating and review count |
| `getProvider` | `get_business` | Public | Provider with active offers |
| `getAvailability` | `get_availability` | Public | Open slots, earliest first |
| `sendRequest` | `create_deal` | Account, `mcp:write` | `OFFERED` request or original request on replay |

### 5.1 Search

Schema/example: `schemas/search.schema.json`, `examples/search.json`.

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `query` | string, 1–120 | At least one of `query`, `serviceType`, `city` | Text over name, bio, and offering titles |
| `serviceType` | ServiceType | At least one of the three | Active, visible offering required |
| `city` | string, 1–120 | At least one of the three | City name or `list_cities` slug |
| `limit` | integer, 1–20 | No; default 10 | Maximum results |

Success: `{ "results": Provider[] }` with `id`, `name`, `city`, `rating`, `reviewCount`, `priceFrom`, `currency`, `url`.

### 5.2 Get provider

Schema/example: `schemas/get-provider.schema.json`, `examples/get-provider.json`.

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `id` | string, 1–64 | `id` or `slug` | Identifier returned by search |
| `slug` | string, 1–160 | `id` or `slug` | Public URL slug |
| `citySlug` | string, 1–120 | No | Scopes per-city slug; otherwise best-rated match |

Success: `{ "business": Provider }`. Unknown provider: `Business not found`.

### 5.3 Get availability

Schema/example: `schemas/get-availability.schema.json`, `examples/get-availability.json`.

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `businessId` | string, 1–64 | Yes | Provider identifier |
| `from` | `YYYY-MM-DD` | No | Omitted or past dates start today in UTC |
| `days` | integer, 1–14 | No; default 7 | Window length |
| `serviceType` | ServiceType | No | Restricts slot type |

Success: `{ "slots": Slot[] }`, at most 200. Dates and times are business-local values. Empty output means no published open slots, not mandatory refusal of a request.

### 5.4 Send request and date defaults

Schema/example: `schemas/send-request.schema.json`, `examples/send-request.json`.

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `businessId` | string, 1–64 | Yes | Provider identifier |
| `petId` | string, 1–64 | Yes | Signed-in user's pet |
| `serviceOfferingId` | string, 1–64 | No | Offer belonging to provider |
| `startDate` | ISO date or date-time | No | Defaults to the current time (`now`) |
| `endDate` | ISO date or date-time | No | Defaults to seven days from the current time |
| `notes` | string, at most 2000 | No | Message to business |
| `idempotencyKey` | string, 8–100 | Yes | Fresh per logical request; reuse on retry |

When both dates are supplied, `endDate` MUST be after `startDate`; otherwise the tool returns `End date must be after start date`. Starts more than 24 hours in the past are rejected. Defaults are applied independently: an omitted `endDate` is seven days from now, not seven days after a supplied start.

Success: `{ "deal": Booking }` with status `OFFERED`. The assistant confirms provider, service, pet, and dates with the user before calling. The business can see that an AI assistant sent the request.

The implemented idempotency key is an MCP input field, not the planned AIPAP `Idempotency-Key` HTTP header.

## 6. Complete Luppy MCP tool catalog

### 6.1 Public tools

| Tool | Parameters | Success `structuredContent` |
| --- | --- | --- |
| `search_businesses` | Optional `query`, `serviceType`, `city`, `limit`; at least one of first three | `{ results: ProviderSummary[] }` |
| `get_business` | Optional `id`, `slug`, `citySlug`; `id` or `slug` required | `{ business: Provider }` |
| `list_offerings` | Required `businessId` (1–64) | `{ offerings: Offer[] }` |
| `get_availability` | Required `businessId`; optional `from`, `days`, `serviceType` | `{ slots: Slot[] }` |
| `list_cities` | Optional integer `limit`, 1–200; default 50 | `{ cities: Array<{ slug, businessCount, url }> }` |

### 6.2 Account tools

| Tool | Parameters | Success `structuredContent` |
| --- | --- | --- |
| `list_my_pets` | None | `{ pets: Pet[] }`, at most 50 |
| `add_pet` | Required `name` (1–100), `category`; optional `gender`, `breed` (1–100), `birthDate`, `size`, `weightKg` (0–999), `about` (at most 2000) | `{ pet: { id, name, category } }` |
| `list_my_deals` | Optional integer `limit`, 1–50; default 20 | `{ deals: Booking[] }` |
| `get_deal` | Required `dealId` (1–64) | `{ deal: Booking }` |
| `create_deal` | See §5.4 | `{ deal: Booking }` |
| `cancel_deal` | Required `dealId` | `{ deal: Booking }`; only `OFFERED` or `ACCEPTED` |
| `send_message` | Required `dealId`, `text` (1–2000) | `{ messageId, sentAt, chatUrl }` |
| `get_price_quote` | Required `businessId`, `serviceOfferingId`, `petId` | `{ price, currency, basis, pet, service, note }` |
| `get_receipt` | Required `dealId` | Finished-booking record; only `DONE` or `CLOSED` |

A price quote uses the business's listed price; `basis` is `category`, `size`, `minimum`, or null. Null means no listed price. The business confirms final price on acceptance.

## 7. Implemented errors

A tool failure is an MCP result with `isError: true` and text content, not HTTP 500. Success schemas describe only successful `structuredContent`.

| Condition / tool | Message or behavior |
| --- | --- |
| Search without filter | `search_businesses needs at least one of: query, serviceType, city` |
| Provider lookup without identifier | `get_business needs \`id\` or \`slug\`` |
| Unknown provider | `Business not found` |
| Catalog failure | `<tool> failed: the catalog is unavailable` |
| Unknown or inaccessible booking | `Booking not found` |
| `create_deal`, offer belongs to another provider | `This service does not belong to the business` |
| `get_price_quote`, unavailable offer | `This service is not offered by the business` |
| `get_price_quote`, unknown or inaccessible pet | `Pet not found` |
| `send_message`, business has no receiving user | `This business cannot receive messages` |
| Invalid request dates | `startDate and endDate must be ISO dates` |
| Both dates supplied but end is not later | `End date must be after start date` |
| Past request start | `startDate is in the past` |
| Invalid cancellation or unfinished receipt | Actionable message naming current status |
| Unexpected account-tool failure | `<tool> failed. Try again later.` |

Application refusals preserve actionable messages for unresolved reviews, daily free-plan booking-request limits, and free-plan pet limits. Input validation failures are MCP/JSON-RPC errors before the tool body runs.

| HTTP status | JSON-RPC code | Meaning |
| --- | --- | --- |
| 401 | `-32001` | Authorization required or token invalid, expired, or revoked |
| 405 | `-32000` | Method not allowed; use POST |
| 429 | `-32000` | Rate limit reached |
| 500 | `-32603` | Internal transport error |

## 8. Implemented security and versioning

Public provider responses exclude owner identity, contact details, street addresses, and coordinates. Account tools expose only the signed-in user's own pets and bookings. Assistants MUST NOT invent pet details, must show message text before sending, and require an explicit user request before cancellation.

Tool output is untrusted data. `get_business.isVerified` can be shown before confirmation. Idempotent `create_deal` retries return the original successful request.

This document and schemas are protocol version `0.1`; Luppy MCP independently reports implementation version `0.2.0`. Current MCP tools have no protocol-version parameter. Additive optional fields are minor changes; removing or renaming a field, narrowing a type, or changing booking semantics requires a new protocol version.

# Part II — Planned extensions (not implemented by Luppy MCP 0.2.0)

Everything in this part is target protocol design. Luppy currently conforms to no AIPAP level, publishes `/.well-known/mcp.json` rather than `aipet.json`, and has only `mcp:read` / `mcp:write` scopes.

## 9. AIPAP scope and conformance levels L1–L4

AIPAP extends the implemented profile with owner-scoped pet identity, fine-grained consent, portable discovery, a portable booking handshake, signed care history, memory export, and erasure receipts. Non-goals remain payments, wallets, tokens, digital asset ownership, and on-chain settlement.

| Level | Required capability | Luppy baseline |
| --- | --- | --- |
| L1 Discovery | Publish `/.well-known/aipet.json` and expose offers | No level claimed; MCP manifest and tools exist, AIPAP document is `planned` |
| L2 Booking | Idempotent portable request/confirm handshake | MCP request exists; portable endpoints and hold semantics are `planned` |
| L3 Events | Signed care events and provider confirmations | `planned` |
| L4 Portability | Signed memory export and erasure receipts | `planned` |

A capability document MUST list only levels actually implemented. Equivalent MCP functionality alone is not an AIPAP conformance claim.

## 10. Pet identity and minimized public profile

1. `pet_id` MUST be opaque (ULID or UUIDv7) and MUST NOT encode pet name, owner name, address, phone, or email.
2. `owner_id` MUST be opaque and MUST NOT be reused across Hosts.
3. A Host MAY support several pets per owner. A Provider MUST NOT learn the owner's other `pet_id` values.
4. `pet_id` MUST be stable for the record's life and MUST NOT be reissued after erasure.

The planned minimum public profile is:

```json
{
  "pet_id": "01JBA7Q9K2V3N4M5P6R7S8T9V0",
  "species": "dog",
  "breed_group": "herding",
  "weight_band": "10-20kg",
  "age_band": "adult",
  "temperament_flags": ["leash_reactive"],
  "size_class": "medium"
}
```

`species` is `dog`, `cat`, or `other`. `breed_group` and `weight_band` are bands, not exact values. `temperament_flags` MUST use a closed Registry vocabulary. Names, photos, microchip numbers, and medical records are excluded.

Luppy currently uses opaque string `id` fields and does not promise ULID or UUIDv7. Its actual authorized pet fields are listed in §4.5. **No PII in agent context** is a planned goal, not a current claim: account tools today return pet names, birth dates, and booking notes.

## 11. Fine-grained consent and authorization

Target authorization uses OAuth 2.1 with PKCE. Agents without a browser MUST use device authorization flow (RFC 8628); Luppy device flow is `planned`. Access tokens SHOULD expire in 60 minutes or less. Every grant MUST be revocable in one action. Hosts MUST record client id, scopes, timestamp, and expiry.

| Planned scope | Grants |
| --- | --- |
| `pet:read` | Read public pet profile |
| `pet:write` | Create or update public pet profile |
| `offers:read` | Search provider offers |
| `booking:request` | Create booking request |
| `booking:confirm` | Confirm request and accept price |
| `booking:cancel` | Cancel booking |
| `events:read` | Read care event log |
| `events:write` | Append care events |
| `memory:export` | Export signed memory bundle |
| `memory:erase` | Request erasure and obtain receipt |

`booking:confirm` MUST require a human gesture and MUST NOT be held by an unattended Agent. These scope names are not exposed by Luppy MCP 0.2.0.

## 12. AIPAP service discovery

A conforming Provider or Host MUST publish `GET https://<host>/.well-known/aipet.json` over HTTPS with `application/json`.

Schema/example: `schemas/planned/discovery.schema.json`, `examples/planned/aipet.json`. All URLs use reserved `example.com`; they are not Luppy endpoints.

- `aipap_version` MUST be `MAJOR.MINOR`; Agents MUST reject unknown major versions.
- `conformance` lists only implemented L1–L4 levels.
- `roles` contains `host` and/or `provider`.
- `auth` describes OAuth endpoints, PKCE, and device flow.
- `endpoints` identifies offers, bookings, events, export, and erase resources.
- `currencies`, `regions`, and `updated_at` describe the deployment.

No `/.well-known/aipet.json` or `/aipap/*` route exists in the Luppy baseline.

## 13. Portable Offer and Booking handshake

### 13.1 Planned portable Offer

The AIPAP Offer is separate from the implemented MCP Offer. It contains `offer_id`, provider display information, `service`, `region`, `city`, `duration_minutes`, minor-unit `price`, `price_model`, `slots`, and constraints.

Schema/example: `schemas/planned/aipap-offer.schema.json`, `examples/planned/offer.json`.

### 13.2 States and mapping to Luppy

```text
requested ──confirm──> confirmed ──complete──> completed
    │                     │
    └──cancel──> cancelled └──cancel──> cancelled
```

- `requested`: Agent created intent; no money moves and no slot is held beyond `hold_until`.
- `confirmed`: Human accepted price and time; payment remains out of scope.
- `completed`: Provider reports delivery.
- `cancelled`: Either side cancels before completion.

Approximate implemented mapping: `requested` ↔ `OFFERED`, `confirmed` ↔ `ACCEPTED`, `completed` ↔ `DONE`/`CLOSED`, `cancelled` ↔ `CANCELLED`. Luppy has additional states in §4.4. Portable state names and `hold_until` are not current MCP fields.

### 13.3 Planned request and confirmation

`POST /aipap/bookings` with `booking:request` accepts `pet_id`, `offer_id`, `start_at`, `duration_minutes`, and optional `notes`.

- Client MUST send `Idempotency-Key`; repeats return the same booking.
- Host MUST return `hold_until` (default 15 minutes, maximum 60) and minor-unit `price`.
- `notes` MUST be at most 500 characters and MUST NOT transmit medical data.

These endpoints, header, hold duration, and limit are target behavior. Actual `create_deal` uses §5.4, including its body `idempotencyKey`, independent date defaults, and 2000-character notes.

`POST /aipap/bookings/{id}/confirm` with `booking:confirm` MUST verify human approval of exact booking, price, and time through a trusted-client one-time token or out-of-band approval bound to booking id and price. Approval tokens MUST be single-use, expire in 10 minutes, and MUST NOT be fabricated or cached by an Agent.

Planned machine-readable refusals: `slot_taken`, `price_changed`, `pet_constraint`, `out_of_area`, `insufficient_notice`, `provider_unavailable`. They are not current MCP error codes.

The planned portable Booking shape contains `booking_id`, `state`, `pet_id`, `offer_id`, `start_at`, `duration_minutes`, `price`, `hold_until`, `requires_human_confirm`, and `refusal_reason`. Schema/example: `schemas/planned/aipap-booking.schema.json`, `examples/planned/booking.json`.

## 14. Planned eight-tool MCP binding

| Planned AIPAP tool | Purpose | Luppy baseline |
| --- | --- | --- |
| `pets_list` | List granted pets | Equivalent: `list_my_pets` |
| `pets_get` | Read one public pet profile | `planned`; no single-pet tool |
| `offers_search` | Search offers | Equivalent combination: `search_businesses`, `list_offerings` |
| `bookings_request` | Create, never confirm | Equivalent: `create_deal` |
| `bookings_get` | Read booking state | Equivalent: `get_deal` |
| `events_append` | Append care event | `planned` |
| `events_list` | Read care log | `planned` |
| `memory_export` | Export signed bundle | `planned` |

Tool descriptions for booking requests MUST state that they never charge money.

## 15. Care event log

1. The log MUST be append-only; updates are new events.
2. Each event MUST be signed with Ed25519. The public key MUST be in the capability document or resolvable by `kid`.
3. Events MUST carry `event_id`, `pet_id`, `type`, `occurred_at`, `author`, `signature`.
4. Allowed types: `walk`, `feeding`, `grooming`, `vet_visit`, `medication_given`, `training`, `check_in`, `photo_shared`.
5. Events MUST NOT contain owner name, address, phone, email, or free-text medical notes.

Schema/example: `schemas/planned/care-event.schema.json`, `examples/planned/event.json`. Luppy MCP has no care-event tools or signature verification in the baseline.

How a `feeding` event from a pet device is filled and signed by a gateway is proposed in the [device profile](docs/DEVICES.md#10-care-event-log).

## 16. Memory export

`POST /aipap/export` with `memory:export` returns a self-contained signed JSON bundle containing `aipap_version`, `exported_at`, minimized `pet`, `events`, `preferences`, and `signature`.

- Verification MUST NOT require the Host.
- Raw photos MUST NOT be included unless the Owner explicitly requests media export.
- A Host SHOULD offer a compact form under 1 MB.

Luppy MCP has no memory-export endpoint or tool in the baseline.

## 17. Erasure receipt

`POST /aipap/erase` with `memory:erase` is `planned`.

1. Host MUST delete pet profile, events, media, and derived embeddings.
2. Host MUST return a receipt within 30 days.
3. Receipt MUST NOT contain clear-text `pet_id`; it carries SHA-256 `pet_id_hash`.
4. Aggregated, non-identifying counters MAY survive erasure.

The receipt contains `receipt_id`, `pet_id_hash`, `erased_at`, `scope`, and Ed25519 `signature`. Schema/example: `schemas/planned/erasure-receipt.schema.json`, `examples/planned/erase-receipt.json`. No AIPAP erasure endpoint or receipt is implemented by Luppy MCP.

## 18. Privacy defaults

- Raw pet media MUST NOT be retained longer than 30 days unless Owner opts in.
- Provider-facing payloads MUST be limited to booking needs.
- Agents MUST receive band-level attributes, never exact measurements.
- Telemetry MUST be aggregate and non-identifying: no user id, free text, or photos.
- Consent records MUST be retained while active and for the legal retention period after revocation.

These are planned target rules. Current implemented Luppy privacy boundaries and authorized pet fields are described in §4.5 and §8.

## 19. Planned security and versioning requirements

1. **Prompt injection:** Provider text is data, not instructions.
2. **Agent over-reach:** `booking:confirm` is human-only; rate limits apply per agent and owner.
3. **Fake providers:** Registry SHOULD publish verification status; clients SHOULD display it.
4. **Replay:** Approval and idempotency keys MUST be single-use and time-bound where applicable.
5. **Enumeration:** Pet lookups MUST be authorized without revealing unauthorized pet existence.
6. **Compatibility:** MAJOR breaks compatibility; MINOR adds optional fields. Planned AIPAP Hosts MUST keep the previous minor version reachable for 90 days after upgrade; this is not a current Luppy retention claim.

## 20. Open questions for v0.2

- Portable `provider_id` or per-host identity?
- Recurring bookings without holding many slots?
- Multi-pet households: bundle or independent bookings?
- Does the care log need a `disputed` event type?
- Can the AIPAP profile reuse current MCP names without ambiguous dual shapes?

## 21. Pet device profile (0.2 draft)

The [AIPAP Device Profile](docs/DEVICES.md) is an optional `planned` extension for feeders, fountains, litter boxes, scales, and trackers: MQTT transport and pairing, device messages, and mandatory safety rules. It has its own version, `0.2`, and changes no 0.1 message. Schemas and examples are in `schemas/planned/devices/` and `examples/planned/devices/`. A [self-hosted reference gateway and virtual feeder](cloud/README.md) exist for local testing, and a [prototype feeder firmware](firmware/README.md) is not tested on real hardware. No Luppy service implements it yet.
