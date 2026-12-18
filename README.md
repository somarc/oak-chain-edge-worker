# Oak Chain Edge Worker

Edge worker for Oak Chain operations APIs and dashboard integration.

## Local Run

```bash
npm run start
```

Process lifecycle scripts:

```bash
bin/start.sh
bin/status.sh
bin/restart.sh
bin/stop.sh
```

Defaults align with mock validator lifecycle:
- PID file: `~/oak-chain/pids/ops-proxy.pid`
- Log file: `~/oak-chain/logs/start-ops-proxy.log`

Default bind:
- `OPS_MOCK_HOST=127.0.0.1`
- `OPS_MOCK_PORT=8787`
- `OPS_MOCK_MODE=static` (set to `proxy` for upstream mode)

Upstream target (proxy mode):
- `OPS_UPSTREAM_BASE=http://127.0.0.1:8090`
- `OPS_UPSTREAM_AUTH_TOKEN`: the validator token, sent upstream on every request

## Inbound Auth

Proxy mode serves what the validator guards with its token, so every `/ops/v1/*` request needs a token in
`Authorization`, as `Bearer <token>` or the bare token (the validator accepts both):
- `OPS_API_AUTH_TOKEN` when set; otherwise the validator token, `OPS_UPSTREAM_AUTH_TOKEN`, so one token serves both.
- `OPS_RUNTIME_AUTH_TOKEN` (optional) restricts `/ops/v1/runtime/*` to a separate operator token.
- With no token at all, the Node server refuses to start (a Worker answers 401). A missing or wrong token gets 401.

Static mode serves fixtures only, never calls upstream, and needs no token unless `OPS_API_AUTH_TOKEN` is set.

## Contract

[`openapi.yaml`](openapi.yaml) describes the `/ops/v1/*` contract this worker publishes. The validator's own source
routes are described in
[`oak-segment-consensus/docs/openapi-validator-source.yaml`](https://github.com/somarc/jackrabbit-oak/blob/trunk/oak-segment-consensus/docs/openapi-validator-source.yaml).

## Health Check

```bash
printf 'header = "Authorization: Bearer %s"\n' "$OPS_UPSTREAM_AUTH_TOKEN" \
  | curl -s --config - http://127.0.0.1:8787/ops/v1/overview
```

`bin/status.sh` does the same. The overview's `leader` is the member that reports itself LEADER in its own cluster
snapshot, with that member's wallet; `leader.status` is `ok`, `unconfirmed` (peers agree but the leader was not
reached), `ambiguous` (several claim it; see `leader.candidates`) or `none`, and `leader.nodeId` is null unless one
leader is known.

## Cloudflare Deploy

Static worker redeploy:

```bash
bin/deploy-cloudflare.sh
```

Proxy worker redeploy against a temporary ngrok tunnel:

```bash
bin/deploy-cloudflare.sh https://abc123.ngrok-free.app
```

Reuse the same upstream already stored in `~/oak-chain/ops-proxy.env`:

```bash
bin/deploy-cloudflare.sh --from-local-env
```

NPM wrapper:

```bash
npm run deploy:quick -- https://abc123.ngrok-free.app
```

If the tunneled upstream requires bearer auth, pass it at deploy time. A proxy-mode Worker then requires the same
token from its own clients (or `OPS_API_AUTH_TOKEN`, set as a Worker secret); without either it answers 401:

```bash
bin/deploy-cloudflare.sh https://abc123.ngrok-free.app --upstream-auth "$OPS_UPSTREAM_AUTH_TOKEN"
```
