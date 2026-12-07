# Architecture: `@lomi./interledger`

**Stack:** Node.js 22 · TypeScript · Rhyza REST Admin API · Open Payments (GNAP + RFC 9421 Ed25519) · Interledger Protocol v4 / W3C STREAM

This package connects an Account Servicing Entity (ASE) sub-ledger in `XOF`, `EUR`, and `USD` to **Rhyza** and **Open Payments** without storing customer or merchant PII inside the Interledger node.

---

## 1. Four-Box Payment Path

```text
+----------------------+    Open Payments / ILP    +----------------------+      REST Webhooks     +-------------------------+    Atomic Credit/Debit    +--------------------------+
| 1. Payer Institution | ------------------------> |    2. Rhyza Node     | ---------------------> | 3. @lomi./interledger   | ------------------------> | 4. Merchant Sub-Ledger   |
|                      |                           |                      | <--------------------- |    Adapter & Screener   |                           |    (XOF / EUR / USD)     |
| Payer approves via   |                           | Quotes, routes ILP   |   REST Admin API +     | HMAC verify, dedupe,    |                           | Settles to local mobile  |
| GNAP at own provider |                           | packets, emits hooks |   GET /rates + IdP     | OFAC screen, two-phase  |                           | money or bank rails      |
+----------------------+                           +----------------------+                        +-------------------------+                           +--------------------------+
```

Only an opaque `pathName` (or salted SHA-256 handle hash in sandbox) is exposed to Rhyza; internal organization and account records remain inside the host ledger.

---

## 2. Webhook & Two-Phase Hold State Machine

Every Rhyza webhook is verified with constant-time HMAC-SHA256 (`src/webhooks/signature.ts`) and deduplicated on both `notif:<notification.id>` and `<event.type>:<entity.id>`:

1. **`payment_intent.completed` (Incoming Collect):**
   - Resolves the local wallet binding for `data.walletAddressId`.
   - Runs three-tier sanctions screening (`src/compliance/sanctions.ts`: sanctioned country/TLD check, exact/substring SDN match, and `>= 60%` token-overlap quarantine).
   - Flagged transfers are recorded as `held_sanctions` with zero balance credit; clean transfers post a single credit.
2. **`payment.created` (Outgoing Send, Two-Phase Hold):**
   - Verifies account status, cumulative unverified-tier caps (`650,000 XOF` default), sanctions rules, and available balance (`balance - activeHolds >= debitAmount`).
   - Calls `POST /payment-intents/:intentId/payments/:id/cancel` immediately on any violation, or places an atomic hold and calls `/approve`.
3. **`payment.completed` / `payment.failed`:**
   - Commits the active hold into a final debit or releases the hold back to available balance.

---

## 3. FX & Environment Safety Invariants

- **CFA-Peg FX Rounding (`src/money.ts`):** Preserves the `1 EUR = 655.957 XOF` fixed parity, applying ceiling rounding to sender debits and floor rounding to receiver credits.
- **Test-Only Default (`src/config.ts`):** `MONEY_ENVIRONMENT=test` and `ALLOW_LIVE_LEDGER=false` by default. Live ledger movements are blocked unless `MONEY_ENVIRONMENT=live`, `ALLOW_LIVE_LEDGER=true`, and the account is explicitly allowlisted.
- **Three-Way Reconciliation (`src/ops/reconcile.ts`):** Compares Rhyza Admin API intents and payments against webhook movements, active holds, and ledger balances.
