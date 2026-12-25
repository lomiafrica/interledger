# Self-Serve Sandbox Peering Guide (`Rafiki` & `Rhyza`)

External **Rafiki** and **Rhyza** staging nodes can peer with `https://interledger.lomi.africa/op` via [https://interledger.lomi.africa/peering](https://interledger.lomi.africa/peering) or `POST https://interledger.lomi.africa/peers/register`.

---

## 1. Node Parameters

- **Open Payments Auth & Resource Server:** `https://interledger.lomi.africa/op`
- **Static ILP Address:** `g.lomi`
- **ILP-over-HTTP Endpoint:** `https://interledger.lomi.africa/op/ilp`
- **Supported Bilateral Settlement Assets:** `USD` (scale `2`), `EUR` (scale `2`), `KES` (scale `2`), `XOF` (scale `0`)
- **Sample Sandbox Wallet Addresses:** `https://interledger.lomi.africa/op/sost`, `https://interledger.lomi.africa/op/yamale`

---

## 2. Programmatic Peer Registration (`POST /peers/register`)

```bash
curl -s -X POST https://interledger.lomi.africa/peers/register \
  -H "Content-Type: application/json" \
  -d '{
    "peerName": "partner-staging",
    "assetCode": "USD",
    "ilpStaticAddress": "g.partner.staging",
    "outgoingEndpoint": "https://ilp-staging.partner.example/ilp"
  }'
```

The response returns an active `incomingAuthToken` (`lomi_peer_...`) pre-seeded with sandbox test liquidity, ready to paste into Rafiki's `createPeer` GraphQL mutation or Rhyza's `POST /peers` Admin API.
