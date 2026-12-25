# `@lomi./interledger`

Open-source TypeScript adapter, Open Payments endpoint server, and ILP-over-HTTP sandbox lab connecting multi-currency merchant ledgers (`XOF`, `EUR`, `USD`) to **Rhyza** and **Open Payments**.

- **Open Payments sandbox base:** [https://interledger.lomi.africa/op](https://interledger.lomi.africa/op)
- **Self-serve Rafiki & Rhyza peering:** [https://interledger.lomi.africa/peering](https://interledger.lomi.africa/peering)
- **Corridor walkthrough & ledger viewer:** [https://interledger.lomi.africa](https://interledger.lomi.africa)
- **Architecture:** [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)
- **Peering & integration guide:** [`docs/PEERING.md`](./docs/PEERING.md)
- **Container & edge hosting:** [`docs/HOSTING.md`](./docs/HOSTING.md)
- **License:** [Apache-2.0](./LICENSE)

---

## Included Modules

1. **Rhyza REST Admin Client (`src/rhyza/admin-client.ts`):** Typed client for `interledger/rhyza` (`/assets`, `/wallet-addresses`, `/peers`, `/liquidity/deposit`, `/rates`, `/payment-intents`, `/quotes`, `/payments`, synchronous two-phase `/approve` and `/cancel`, `/grants`) with canonical JSON HMAC-SHA256 request signing and retry backoff.
2. **Open Payments & GNAP Signing (`src/rhyza/open-payments-client.ts`, `src/rhyza/signing.ts`):** Wallet address and JWKS discovery, incoming payment lookup, Ed25519 key generation, and RFC 9421 HTTP Message Signatures (`Content-Digest`, `Signature-Input`, `Signature`).
3. **Rhyza IdP Consent Client (`src/rhyza/idp-client.ts`):** Constant-time `x-idp-secret` client for `/grant/:id` and `/interaction/:grantId/accept|reject` with `frame-ancestors 'none'` CSP headers.
4. **CFA-Peg FX Pull & Push (`src/fx/rates-service.ts`, `src/money.ts`):** Serves Rhyza's `GET /rates?base=XOF&peerId=...` Pull endpoint and `POST /rates` Push sync, preserving the fixed `1 EUR = 655.957 XOF` parity with ceiling rounding on sender debits and floor rounding on receiver credits.
5. **Binary OER ILP v4 & W3C STREAM Packet Codec (`src/ilp/oer-packet.ts`):** Zero-dependency encoder/decoder for `ILP Prepare` (`0x0c`), `ILP Fulfill` (`0x0d`), and `ILP Reject` (`0x0e`) packets, supporting `ilp-protocol-stream` HMAC fulfillment (`ilp_stream_fulfillment`) and `peer.config` CCP route probes.
6. **Sub-Ledger Bridge, Sanctions & Reconciler (`src/adapter/interledger-adapter.ts`, `src/compliance/sanctions.ts`, `src/ops/reconcile.ts`):** Zero-PII bare `pathName` mapping, dual-key webhook deduplication, three-tier pre-credit OFAC screening, two-phase outgoing holds, Starter outgoing caps, and three-way reconciliation.

---

## Local Quick Start

```bash
pnpm install
cp .env.example .env
pnpm demo
pnpm reconcile
```

## Verification

```bash
pnpm typecheck
pnpm test
pnpm knip
pnpm build
```

## HTTP Routes (`pnpm start`, default `:3460`)

| Method        | Path                            | Auth                | Purpose                                                                                           |
| ------------- | ------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| `GET`         | `/health`, `/ready`             | Public              | Liveness, readiness, and environment safety flags                                                 |
| `GET`         | `/peering`                      | Public              | Self-serve sandbox peering page with Rafiki GraphQL & Rhyza REST snippets                         |
| `POST`        | `/peers/register`               | Public (sandbox)    | Issue a sandbox `ILP-over-HTTP` peer token with test liquidity                                    |
| `GET`         | `/op/:code`, `/op/:code/jwks.json` | Public           | Open Payments wallet & Ed25519 JWKS discovery                                                     |
| `POST`        | `/op`                           | Public              | Open Payments GNAP grant request endpoint                                                         |
| `POST`, `GET` | `/op/incoming-payments`, `/op/quotes` | `GNAP` token  | Open Payments resource endpoints                                                                  |
| `POST`        | `/op/ilp`                       | `Bearer` peer token | `ILP-over-HTTP` binary OER `0x0c` STREAM packet & JSON test endpoint                              |
| `GET`         | `/rates?base=XOF&peerId=...`    | Internal            | Rhyza FX Pull endpoint                                                                            |
| `POST`        | `/webhooks/rhyza`               | HMAC signature      | Rhyza webhook listener (`payment_intent.*`, `payment.*`, `grant.revoked`)                         |
