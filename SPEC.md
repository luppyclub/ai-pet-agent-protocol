# AI Pet Agent Protocol v0.1

Status: Draft

Protocol version: `0.1`

Implementation baseline: Luppy MCP server `0.2.0`, reviewed on 2026-12-16

## 1. Purpose and conventions

AI Pet Agent Protocol defines a small, shared model for discovering pet-care providers, inspecting their offers and availability, and sending booking requests. Version 0.1 is a protocol profile derived from the public Luppy MCP implementation. It does not claim capabilities beyond that implementation.

The key words **implemented** and **planned** distinguish current behavior from proposed behavior. Fields and tools not marked `planned` are present in the implementation baseline.

Luppy MCP uses JSON-RPC over MCP Streamable HTTP. Tool calls return both text content and MCP `structuredContent`; the JSON examples in this repository show the input and the `structuredContent` success value, not the surrounding JSON-RPC or MCP envelope. Dates and times follow the field-specific rules below. Identifiers are opaque strings.

Implementation source of truth:

- `src/lib/mcp/manifest.ts`
- `src/lib/mcp/server.ts`
- `src/lib/mcp/tools/search-businesses.ts`
- `src/lib/mcp/tools/read-tools.ts`
- `src/lib/mcp/tools/account-tools.ts`
- `src/lib/mcp/tools/shared.ts`

## 2. Transport and authentication

| Endpoint | Transport | Authentication | Implemented scope |
| --- | --- | --- | --- |
| `https://luppy.club/api/mcp` | MCP Streamable HTTP, stateless, JSON responses | None | Five public catalog tools with `mcp:read` |
| `https://luppy.club/api/mcp/account` | MCP Streamable HTTP, stateless, JSON responses | OAuth 2 access token | Catalog tools plus account tools when `mcp:write` is granted |

The account endpoint advertises OAuth authorization-server and protected-resource metadata. A missing, invalid, expired, or revoked token receives HTTP 401 and a `WWW-Authenticate` challenge. `GET` and `DELETE` are not supported; clients use `POST`.

Public calls are limited to 60 requests per minute per IP. Account calls are limited to 120 requests per minute per OAuth grant. Rate-limit responses include `Retry-After` when available.

## 3. Core operations

The protocol uses four transport-neutral operation names. Each maps to an implemented Luppy MCP tool.

| Protocol operation | Luppy MCP tool | Access | Result |
| --- | --- | --- | --- |
| `search` | `search_businesses` | Public | Matching provider summaries, ordered by rating and then review count |
| `getProvider` | `get_business` | Public | One provider with active offers |
| `getAvailability` | `get_availability` | Public | Open slots, earliest first |
| `sendRequest` | `create_deal` | Account, `mcp:write` | A new booking request in `OFFERED` status, or the original request on an idempotent replay |

Schemas and fictional examples:

| Operation | Schema | Example |
| --- | --- | --- |
| `search` | `schemas/search.schema.json` | `examples/search.json` |
| `getProvider` | `schemas/get-provider.schema.json` | `examples/get-provider.json` |
| `getAvailability` | `schemas/get-availability.schema.json` | `examples/get-availability.json` |
| `sendRequest` | `schemas/send-request.schema.json` | `examples/send-request.json` |

### 3.1 Search

Input:

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `query` | string, 1–120 characters | At least one of `query`, `serviceType`, `city` | Case-insensitive text over provider name, bio, and offering titles |
| `serviceType` | ServiceType | At least one of the three | Requires an active, visible offering of this type |
| `city` | string, 1–120 characters | At least one of the three | City name or a slug returned by `list_cities` |
| `limit` | integer, 1–20 | No | Maximum results; default 10 |

Success: `{ "results": Provider[] }`. Search results contain `id`, `name`, `city`, `rating`, `reviewCount`, `priceFrom`, `currency`, and `url`. `priceFrom` is the cheapest price across active, visible offers and is `null` if none is priced.

### 3.2 Get provider

Input:

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `id` | string, 1–64 characters | `id` or `slug` | Provider identifier returned by search |
| `slug` | string, 1–160 characters | `id` or `slug` | Last segment of the provider's public URL |
| `citySlug` | string, 1–120 characters | No | Scopes `slug`, which is unique per city; without it, the best-rated match wins |

Success: `{ "business": Provider }`, including active, visible offers. An unknown provider is the tool error `Business not found`.

### 3.3 Get availability

Input:

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `businessId` | string, 1–64 characters | Yes | Provider identifier |
| `from` | `YYYY-MM-DD` | No | First day; omitted or past dates start today in UTC |
| `days` | integer, 1–14 | No | Window length; default 7 |
| `serviceType` | ServiceType | No | Restricts results to this service type |

Success: `{ "slots": Slot[] }`. Each slot has `id`, `date`, `startTime`, `endTime`, `serviceType`, and nullable `price`. Dates and times are the business's local calendar values. A slot is returned only when it is available and live appointments are below capacity; at most 200 slots are returned. An empty list means no published open slots in the window, not that the business must reject a request.

### 3.4 Send request

Input:

| Field | Type | Required | Semantics |
| --- | --- | --- | --- |
| `businessId` | string, 1–64 characters | Yes | Provider identifier |
| `petId` | string, 1–64 characters | Yes | One of the signed-in user's pets |
| `serviceOfferingId` | string, 1–64 characters | No | Offer identifier; it must belong to the provider |
| `startDate` | ISO date or date-time | No | Requested start; starts more than 24 hours in the past are rejected |
| `endDate` | ISO date or date-time | No | Requested end |
| `notes` | string, at most 2000 characters | No | Message to the business |
| `idempotencyKey` | string, 8–100 characters | Yes | Fresh key per logical request; reuse only when retrying that request |

Success: `{ "deal": Booking }`. The new booking has status `OFFERED`; it is not a confirmed appointment. The business accepts or declines it. A repeated successful `idempotencyKey` returns the original booking instead of creating another one.

The assistant must confirm the provider, service, pet, and dates with the user before calling. The business can see that the request came through an AI assistant.

## 4. Entities

### 4.1 Provider — implemented

Schema: `schemas/provider.schema.json`.

| Field | Type | Presence and meaning |
| --- | --- | --- |
| `id` | string | Always; opaque provider identifier |
| `name` | string | Always |
| `bio` | string or null | Full provider response only |
| `city` | string or null | Always; the only public location attribute in v0.1 |
| `rating` | number | Always; aggregate rating, defaulting to 0 |
| `reviewCount` | integer | Always; aggregate count, defaulting to 0 |
| `isVerified` | boolean | Full provider response only |
| `priceFrom` | number or null | Always; cheapest active offer price |
| `currency` | string | Always; defaults to `USD` when the provider has no currency |
| `url` | string | Always; public provider page |
| `offerings` | Offer[] | Full provider response only; active, visible offers |

Search and full-provider responses share the schema. `bio`, `isVerified`, and `offerings` are omitted from search results.

### 4.2 Service — implemented as a classification

Schema: `schemas/service.schema.json`.

A Service is a `serviceType` classification used by offers, search, availability, and bookings. There is no standalone service lookup operation in v0.1.

Implemented `ServiceType` values:

`SITTING`, `GROOMING`, `WALKING`, `TRANSFER`, `DAY_CARE`, `TRAINING`, `BOARDING`, `VET`, `PHOTOGRAPHY`, `SHELTER`, `BREEDER`, `INSURANCE`, `SPA`.

### 4.3 Offer — implemented

Schema: `schemas/offer.schema.json`. The implementation calls this entity an `offering` or `serviceOffering`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Opaque offer identifier |
| `serviceType` | string | Service classification |
| `title` | string or null | Public title |
| `description` | string or null | Public description |
| `durationMin` | number | Duration in minutes |
| `priceFrom` | number or null | Lowest listed category or size price |
| `currency` | string | Offer currency, falling back to the provider currency |
| `isBookable` | boolean | Whether the active offer is bookable |

The public catalog exposes only the starting price. A signed-in user can obtain the listed price for a particular pet through `get_price_quote`.

### 4.4 Location — partial; standalone object planned

Schema: `schemas/location.schema.json`.

Version 0.1 exposes only `Provider.city`, which may be `null`. A separate Location result or lookup is `planned`. Owner names, phone numbers, email addresses, street addresses, and coordinates are outside the public MCP privacy boundary and are not v0.1 protocol fields.

### 4.5 Request / Booking — implemented

Schema: `schemas/booking.schema.json`. The implementation names this entity `Deal`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Booking identifier |
| `status` | enum | `OFFERED`, `ACCEPTED`, `IN_PROCESS`, `DONE`, `CLOSED`, `CANCELLED`, `DECLINED`, `EXPIRED`, or `MISSED` |
| `price` | number or null | Recorded booking price |
| `currency` | string | Price currency |
| `startDate`, `endDate` | ISO date-time strings | Requested booking interval |
| `notes` | string or null | Request notes |
| `createdAt` | ISO date-time string | Creation time |
| `viaAssistant` | boolean | True when the request source is an AI assistant |
| `pet` | `{ id, name }` | The user's pet |
| `business` | `{ id, name }` | The provider |
| `service` | `{ id, serviceType, title }` or null | Selected offer |
| `url` | string | Booking page |

`OFFERED` means awaiting the business. `ACCEPTED` means confirmed by the business. `DECLINED`, `CANCELLED`, and `EXPIRED` are final states described by the account tools. Payment is handled directly between user and business.

### 4.6 ReviewSummary — aggregate fields implemented; standalone object planned

Schema: `schemas/review-summary.schema.json`.

The aggregate consists of `rating` and `reviewCount`, currently flattened into Provider responses. A nested or standalone ReviewSummary result is `planned`. Review text and a review-list operation are not exposed by the implementation baseline.

### 4.7 Supporting objects

An availability `Slot` contains `id`, local calendar `date`, `startTime`, `endTime`, `serviceType`, and nullable `price`. Its schema is defined in `schemas/get-availability.schema.json`.

An account Pet contains `id`, `name`, `category`, `gender`, nullable `size`, nullable `breed`, and nullable `birthDate`. `add_pet` returns only `id`, `name`, and `category`.

## 5. Complete Luppy MCP tool catalog

The four core operations are a portable profile. The reference implementation also exposes the following tools. All parameters below are implemented, not proposed.

### 5.1 Public tools

| Tool | Parameters | Success `structuredContent` |
| --- | --- | --- |
| `search_businesses` | Optional `query`, `serviceType`, `city`, `limit`; at least one of the first three is required. See §3.1. | `{ results: ProviderSummary[] }` |
| `get_business` | Optional `id`, `slug`, `citySlug`; `id` or `slug` is required. See §3.2. | `{ business: Provider }` |
| `list_offerings` | Required `businessId` (1–64 characters) | `{ offerings: Offer[] }`; unknown provider is a tool error |
| `get_availability` | Required `businessId`; optional `from`, `days`, `serviceType`. See §3.3. | `{ slots: Slot[] }` |
| `list_cities` | Optional integer `limit`, 1–200; default 50 | `{ cities: Array<{ slug, businessCount, url }> }`, largest city first |

### 5.2 Account tools

All account tools require the account endpoint and the `mcp:write` scope, including tools annotated read-only. They act only as the signed-in user and are audited by the implementation.

| Tool | Parameters | Success `structuredContent` |
| --- | --- | --- |
| `list_my_pets` | None | `{ pets: Pet[] }`, at most 50, newest first |
| `add_pet` | Required `name` (1–100), `category`; optional `gender`, `breed` (1–100), `birthDate`, `size`, `weightKg` (0–999), `about` (at most 2000) | `{ pet: { id, name, category } }` |
| `list_my_deals` | Optional integer `limit`, 1–50; default 20 | `{ deals: Booking[] }`, newest first |
| `get_deal` | Required `dealId` (1–64) | `{ deal: Booking }` for the user's own booking |
| `create_deal` | See §3.4 | `{ deal: Booking }` |
| `cancel_deal` | Required `dealId` | `{ deal: Booking }`; only `OFFERED` or `ACCEPTED` can be cancelled by an assistant |
| `send_message` | Required `dealId` and `text` (1–2000) | `{ messageId, sentAt, chatUrl }`; sends as the user in the booking chat |
| `get_price_quote` | Required `businessId`, `serviceOfferingId`, `petId` | `{ price, currency, basis, pet, service, note }`; `basis` is `category`, `size`, `minimum`, or null |
| `get_receipt` | Required `dealId` | `{ dealId, status, amount, currency, business, service, pet, startDate, endDate, url, note }`; only `DONE` or `CLOSED` |

`add_pet.category` accepts `DOG`, `CAT`, `BIRD`, `FISH`, `REPTILE`, `RABBIT`, `FERRET`, `GUINEA_PIG`, `UNGULATE`, or `OTHER`. `gender` accepts `MALE`, `FEMALE`, or `UNKNOWN`; `size` accepts `XS`, `S`, `M`, `L`, `XL`, or `XXL`. `birthDate` is `YYYY-MM-DD`.

A price quote uses the business's listed price. A null quote means the business has not listed a price. The business confirms the final price when accepting. A receipt is a finished-booking record, not a payment or tax receipt.

## 6. Errors

### 6.1 Tool errors

A tool-level failure is an MCP result with `isError: true` and text content; it is not an HTTP 500. Success schemas in this repository describe only successful `structuredContent`.

Implemented messages include:

| Condition | Message or behavior |
| --- | --- |
| Search without a filter | `search_businesses needs at least one of: query, serviceType, city` |
| Provider lookup without an identifier | `get_business needs \`id\` or \`slug\`` |
| Unknown provider | `Business not found` |
| Catalog failure | `<tool> failed: the catalog is unavailable` |
| Unknown or inaccessible own booking | `Booking not found` |
| Offer belongs to another provider | `This service does not belong to the business` |
| Invalid request dates | `startDate and endDate must be ISO dates` |
| Past request start | `startDate is in the past` |
| Invalid cancellation state | Explains that the current status cannot be cancelled by an assistant |
| Unfinished booking receipt | Explains that receipts exist only for finished bookings and names the current status |
| Unexpected account-tool failure | `<tool> failed. Try again later.` |

Application refusals retain their actionable messages. In particular, unresolved completed-booking reviews, the daily free-plan booking-request limit, and the free-plan pet limit ask the user to resolve the limit in Luppy or upgrade. The implementation may add messages without changing the success schema.

Input-schema validation failures are MCP/JSON-RPC protocol errors and can occur before the tool body runs.

### 6.2 Transport errors

| HTTP status | JSON-RPC code | Meaning |
| --- | --- | --- |
| 401 | `-32001` | Account authorization is required or the token is invalid, expired, or revoked |
| 405 | `-32000` | Method not allowed; use POST |
| 429 | `-32000` | Public or account rate limit reached |
| 500 | `-32603` | Internal transport error |

## 7. Versioning and compatibility

- This document and its schemas are protocol version `0.1`. The reference MCP server reports its own implementation version, currently `0.2.0`.
- Tool names and parameter names use the MCP names verbatim. The transport-neutral operation aliases are documentation identifiers, not extra MCP methods.
- New optional input fields and new result fields are additive. Existing clients must ignore unknown additive result fields when a future schema permits them.
- Removing or renaming a field, narrowing a value type, or changing booking semantics requires a new protocol version and migration notes.
- The current MCP tool schemas do not include a protocol-version parameter. Version discovery uses the MCP server metadata and `/.well-known/mcp.json`.
- Features labeled `planned` are not callable and must not be presented to users as available.

## 8. Privacy and booking safety

Public provider responses exclude owner identity, contact details, street addresses, and coordinates. Account tools expose only the signed-in user's own pets and bookings. Assistants must not invent pet details, must show message text before sending it, and must obtain an explicit user request before cancelling a booking.

A booking request is not a confirmation. Availability is not a reservation. Luppy does not take booking payments; the user pays the business directly.
