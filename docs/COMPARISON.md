# Why AIPAP has no token

AIPAP addresses real-world pet care through scoped owner consent and human-confirmed booking requests. It does not use wallets, blockchain identity, transferable tokens, or generation credits.

This document describes the protocol design. Features marked `planned` are not deployed by Luppy MCP 0.2.0; see [SPEC.md](../SPEC.md) for the implementation boundary.

| Question | Wallet-first companion pattern | AIPAP |
| --- | --- | --- |
| What is the purpose? | Digital companion and credit system | Discovery, booking requests, and portable real-world care history |
| How is identity established? | Wallet key | Owner account and revocable consent grant |
| How does an agent request care? | No protocol booking handshake is implied | Agent creates a request; a human confirms it |
| How is payment handled? | Crypto or card credits | Out of protocol scope; current Luppy users pay the business directly |
| Where does care history live? | Application-specific | Signed JSON export between conforming hosts (`planned`) |
| What does erasure return? | Application-specific | Hash-based erasure receipt (`planned`) |

## Design choices

1. **A human confirms money.** The agent proposes a booking and does not accept a charge.
2. **Minimize personal data.** Public provider responses exclude owner identity, contact details, street addresses, and coordinates. The stricter band-level AIPAP pet profile is `planned`; current authorized Luppy responses also contain pet names, birth dates, and booking notes.
3. **Portable history.** Signed export and append-only signed care events are protocol goals, not claims about the current Luppy deployment.
4. **No monetary claims for points.** Points or levels have no transfer, redemption, or monetary value.

## Ideas retained without crypto

- Export as a first-class portability feature (`planned`).
- Append-only, signed event history for an auditable care log (`planned`).
- Owner-controlled consent and deletion rather than wallet ownership.

## Excluded mechanisms

- Wallet gating for protocol access.
- Tokens or points with monetary claims.
- On-chain booking, payment, or identity settlement.
