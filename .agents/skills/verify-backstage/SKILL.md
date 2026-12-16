---
name: verify-backstage
description: Verify Backstage container startup, frontend serving, and GitHub-only authentication against a throwaway Postgres.
---

# Verify Backstage

## Launch

Use Docker on the current machine, Node 24 and Corepack for source checks.
Run `yarn install --immutable`, `yarn tsc`, `yarn lint:all`, `yarn prettier:check`, and
`yarn test --watch=false --runInBand`. Build with
`docker build -t backstage:proof .`, or pull the shipped artifact with
`docker pull ghcr.io/alaborderie/backstage:latest`.
Run `bash scripts/verify-image.sh backstage:proof` (or the GHCR image).
This launches a uniquely named network, Postgres 17, and app with dummy OAuth
credentials. It waits for the real readiness route and removes containers on exit.

## Doctor

Run `docker info` before launch. During a failed run read `backend.log` from the
printed evidence directory. A readiness HTTP 200 is required before driving auth.
Ports are allocated dynamically on loopback; never reuse another instance.

## Drive

The executable helper `scripts/verify-image.sh` requests readiness and `/`, then
checks guest refresh returns 404, runner credential requests without a run token
return the plugin's 401, and GitHub start redirects to GitHub. Run once without
`CLOUD_AGENTS_RUNNER_BACKEND_URL` and once with it set to a runner-reachable base
URL to check the optional production config. The helper also checks the runtime
UID.

## Ember routes and responsive UI

For local browser checks, use a runtime-only guest config;
`packages/backend/src/config.test.ts` fails if committed config enables guest. Start the built image with isolated Postgres and dummy OAuth
and cloud-agents values, as in the smoke helper, adding this config at runtime.
No real agent, kubeconfig, credentials, or Kubernetes calls are needed for UI
checks. Do not run the real-agent recipe below when only checking UI.

Choose Guest, then inspect `/` (home), `/catalog`, `/cloud-agents`,
`/cloud-agents/new`, and `/cloud-agents/settings` at widths 1440px and 390px.
Require `body[data-theme-name="ember"]`, no horizontal document overflow, and
no console errors from app or plugin code. Home must show the greeting, tiles,
Overnight, Open issues, Pull requests and Cloud agents. The cloud widgets'
defaultConfig component names are `home-page-widget:cloud-agents/digest` and
`home-page-widget:cloud-agents/cloud-agents`: upstream uses its extension ID
because each widget declares no explicit `params.name`. The grid layout lives
in `page:home` `defaultConfig` in `app-config.yaml`. Loaded lists scroll
within their panels.
The catalog now lives at `/catalog`, not `/`.

## Cyber

Run `yarn test --watch=false --runInBand cyber`. The image smoke test checks
that anonymous requests to `/api/cyber/overview` return 401. With dummy App
settings and a runtime-only guest other than the owner, open `/cyber` and
require a 403 from that endpoint. Intercept the request with synthetic
histories in the local test client, choose Retry and check the sidebar entry,
repository and scanner filters, totals and history at the widths above. Keep
real artifacts, credentials and GitHub responses out of browser tests.

## Catalog inventory

Requires Docker, kubectl access to the k3s cluster, and Python 3. Start the
image against the live cluster and the GitHub App, then run the checker:

```sh
bash scripts/start-catalog-check.sh <image>
python3 scripts/check-catalog.py http://localhost:17010
```

The launcher reads the App id and key from Secret `default/backstage-secrets`
into mode-600 files and never prints them. It enables guest only in its runtime
config. The checker signs in as guest, waits for the first refresh, and
requires: `namespace`, `ingress-route` and `database` Resources; `api`,
`frontend`, `bot`, `cronjob`, `worker` and `service` Components; repository
Components in the `alaborderie` and `duscraft` namespaces; the duscraft
membership; `garry-api`, `keyroll` and `sfg-bot` linked to their repositories;
`garry-api-route` serving `garry-api`; and `garry-api` and `backstage`
depending on their databases. It prints the `job` count for information, since
the cluster has no standalone Job. `pensee-api` links only once the App is
installed on duscraft. In the browser, choose Guest and inspect `/catalog`,
`/catalog/default/component/garry-api`, `/catalog/duscraft/component/garry`
and `/catalog/default/resource/garry-api-route` at 1440px and 390px with the
Ember checks above. Run the printed `stop.sh` afterwards.

## Evidence

The helper prints `/tmp/backstage-proof.*`, containing `backend.log`,
`readiness.json`, `index.html`, `guest.json`, `runner.json`, and `github.headers`.
Preserve it.
These exercise the production HTTP routes on the real image and real Postgres.
Dummy OAuth credentials prove configuration and redirect only; a completed login
requires the owner's GitHub session and real credentials. The resolver's source
unit test independently proves owner acceptance and other-user rejection.

## Cleanup

The helper trap removes only the containers and network it created, even on
failure. It preserves the evidence directory. Never kill shared services.

## Helpers

`bash scripts/verify-image.sh <image>` runs launch, doctor through readiness,
drive, evidence capture, and cleanup. A nonzero exit means failure. It also
proves startup survives an unreachable cluster and dummy GitHub App values.
`scripts/start-catalog-check.sh` and `scripts/check-catalog.py` prove the
catalog inventory against the live cluster.

## Cloud agents

Initialize the pinned source with `git submodule update --init --recursive`
before installing. The production smoke helper supplies dummy cloud-agents
settings and still requires guest refresh HTTP 404. For a real agent check,
follow README's "Local image check against kind": start the runtime-only guest
config with `scripts/start-cloud-agents-check.sh <image>`, then run
`python3 scripts/run-cloud-agent-check.py http://localhost:17007`. This stores
local credentials through the API without printing them and requires a real
OpenCode sandbox agent to succeed. Inspect `/cloud-agents` and
`/cloud-agents/settings` in the browser, choosing Guest. Use the launcher's
printed cleanup command and remove its evidence directory after inspection
(the directory contains a kind admin kubeconfig). No production deployment or
secret changes are part of verification.
