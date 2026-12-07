# Self-Serve Sandbox Peering Guide (`Rafiki` & `Rhyza`)

External **Rafiki** and **Rhyza** staging nodes can peer with `https://open.lomi.africa` in under two minutes via the web form at [https://open.lomi.africa/peering](https://open.lomi.africa/peering) or via `POST https://open.lomi.africa/peers/register`.

---

## 1. Node Parameters

- **Open Payments Auth & Resource Server:** `https://open.lomi.africa`
- **Static ILP Address:** `g.lomi`
- **ILP-over-HTTP Endpoint:** `https://open.lomi.africa/ilp`
- **Supported Bilateral Settlement Assets:** `USD` (scale `2`), `EUR` (scale `2`), `KES` (scale `2`), `XOF` (scale `0`)
- **Sample Sandbox Wallet Addresses:** `https://open.lomi.africa/sost`, `https://open.lomi.africa/yamale`

---

## 2. Programmatic Peer Registration (`POST /peers/register`)

```bash
curl -s -X POST https://open.lomi.africa/peers/register \
  -H "Content-Type: application/json" \
  -d '{
    "peerName": "partner-staging",
    "assetCode": "USD",
    "ilpStaticAddress": "g.partner.staging",
    "outgoingEndpoint": "https://ilp-staging.partner.example/ilp"
  }'
```

The response returns an active `incomingAuthToken` (`lomi_peer_...`) pre-seeded with sandbox test liquidity, ready to paste into Rafiki's `createPeer` GraphQL mutation or Rhyza's `POST /peers` Admin API.
