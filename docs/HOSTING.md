# Container & Edge Hosting

`@lomi./interledger` runs either as a standalone single-container sandbox (`RHYZA_EMBEDDED_TWIN=true`, ~45 MB RAM) or alongside an external `interledger/rhyza` cluster (`RHYZA_EMBEDDED_TWIN=false`).

## Environment Variables

```env
PORT=3460
HOST=0.0.0.0
PUBLIC_BASE_URL=https://interledger.lomi.africa
INTERLEDGER_ENABLED=true
RHYZA_EMBEDDED_TWIN=true
MONEY_ENVIRONMENT=test
ALLOW_LIVE_LEDGER=false
LAB_API_KEY=<32-byte-random-secret>
PUBLIC_SANDBOX_PEER_TOKEN=<random-sandbox-peer-secret>
FX_USD_TO_XOF=560
FX_EUR_TO_XOF=655.957
FX_USD_TO_KES=129.5
FX_SPREAD_BPS=200
FX_RATE_TTL_SECS=300
```

## Edge Proxy (`edge/`)

The Cloudflare Worker in `edge/worker.mjs` routes custom domains (`open.lomi.africa` and `interledger.lomi.africa`) to the container origin, setting `x-lomi-public-host` and `x-forwarded-proto: https`. Set `UPSTREAM_ORIGIN` in `edge/worker.mjs` to your container's HTTPS origin before running `wrangler deploy`.
