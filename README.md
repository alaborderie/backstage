# Backstage

Antoine's developer portal, scaffolded with Backstage 1.56.0 and the new backend
and frontend systems. The backend serves the bundled frontend in production.
Only the authenticated GitHub login `alaborderie` can sign in. Guest auth is absent from production. A runtime-only local check config can
enable it. Deployment to Kubernetes is managed separately.

## Local development

Use Node.js 24 LTS, Corepack, and a native build toolchain (Python 3, make, g++).

```sh
corepack enable
git submodule update --init --recursive
yarn install --immutable
export AUTH_GITHUB_CLIENT_ID=your-oauth-client-id
export AUTH_GITHUB_CLIENT_SECRET=your-oauth-client-secret
export CLOUD_AGENTS_RUNNER_IMAGE=ghcr.io/alaborderie/cloud-agent-runner:sha-de01b1b
export CLOUD_AGENTS_ENCRYPTION_KEY="$(openssl rand -base64 32)"
yarn start
```

Open http://localhost:3000. Local development uses in-memory SQLite and the
catalog user in `catalog/org.yaml`. Create a GitHub OAuth app with callback URL
`http://localhost:7007/api/auth/github/handler/frame`. Dummy credentials allow
startup but cannot complete GitHub login. Real login requires the OAuth app.

```sh
yarn tsc
yarn lint:all
yarn prettier:check
yarn test --watch=false --runInBand
docker build -t backstage:local .
bash scripts/verify-image.sh backstage:local
```

The smoke test creates isolated throwaway containers and removes them afterward.
It saves readiness, auth responses, frontend HTML, and logs in a printed
`/tmp/backstage-proof.*` directory.

## Production

Pushes to `main` build and smoke-test the container in GitHub Actions, then publish
`ghcr.io/alaborderie/backstage:<full-commit-sha>` and `:latest`. PRs run TypeScript,
lint, and tests, plus the same image build and smoke test without the publish. The
image runs as the non-root `node` user on port 7007. Route
HTTPS to this port through Traefik. Probe `/.backstage/health/v1/readiness`.

The production public URL is https://backstage.antoinelaborderie.com. Configure
the production GitHub OAuth app callback as
`https://backstage.antoinelaborderie.com/api/auth/github/handler/frame`.

| Environment variable        | Purpose                                                    |
| --------------------------- | ---------------------------------------------------------- |
| `AUTH_GITHUB_CLIENT_ID`     | GitHub OAuth client ID, required locally and in production |
| `AUTH_GITHUB_CLIENT_SECRET` | GitHub OAuth secret, required locally and in production    |
| `BACKEND_SECRET`            | Stable random backend shared secret, production only       |
| `POSTGRES_HOST`             | PostgreSQL host, production only                           |
| `POSTGRES_PORT`             | PostgreSQL port, usually `5432`, production only           |
| `POSTGRES_USER`             | PostgreSQL role, production only                           |
| `POSTGRES_PASSWORD`         | PostgreSQL password, production only                       |
| `GITHUB_APP_ID`             | GitHub App id for the catalog inventory, production only   |
| `GITHUB_APP_PRIVATE_KEY`    | GitHub App private key, production only                    |

The Postgres role must be able to create Backstage plugin databases. Persist the
Postgres data and provide TLS options through an additional config file if the
Postgres connection requires them. Keep credentials outside git. The allowlist
checks the GitHub-authenticated username, case-insensitively, then resolves
`user:default/alaborderie` through the catalog. Missing catalog users fail closed.
GitHub usernames can be renamed; review this allowlist if ownership changes.

## Cyber

Open Cyber in the Ember sidebar (More on mobile) at `/cyber`. Only the catalog
owner can read `GET /api/cyber/overview?v=2`. Already-open older tabs use the
unversioned endpoint, which returns only Trivy and Betterleaks individual runs.
The backend uses the existing GitHub App installation to request Actions read access scoped to the private
`alaborderie/cyber-lab` repository. The page needs no user GitHub token. The report reader fetches data only on demand.

The API returns one history per scanner. Each history has a scanner name,
a list of runs and an optional `unavailable` flag. Each run has an Actions ID,
a timestamp, status and, when known, the target repository. Successful reports
include the commit and severity totals. The latest report per target includes
up to 100 findings, ordered by severity. The browser builds GitHub links from
validated fields. Free text, report URLs and raw IDs stay out of responses.
Anonymous requests receive 401, other users 403 and collection failures 503.
The backend caches the projected response for two minutes in memory. An open
page refreshes every three minutes.

For Trivy, Opengrep and Betterleaks, the reader selects up to eight trusted
main-branch runs from the latest 30 and matches each run against the latest
100 named artifacts. It accepts a single `report.json` in the v1 format from
the corresponding workflow, with limits of 2 MiB compressed and 4 MiB expanded.
Missing or expired reports, failures and running jobs make results unknown.
A run without a known target blocks older results for that scanner from the
summary. Reports older than eight days stay in history. This allows one day of
slack for weekly scans. A zero applies only to the recent successful scans in
the selected scope.

### Personal repository coverage

The owner-only overview also reads the latest trusted dispatch of
`portfolio.yml` in the same private repository. This separate view covers
personal repositories without counting individual workflows twice. A row
contains the repository, revision and one UTC timestamp plus five counters
(critical, high, medium, low, unknown) per scanner. A null count array indicates
failure. The view marks results stale after eight days. For recent successful scans the owner can
page through filtered details from the matching `cyber-lab-findings` artifact
(8 MiB compressed, 16 MiB expanded). The reader checks the repository, scanner,
commit, timestamp and severity counts against the summary. Betterleaks
uses masked aliases and historical revisions when available. Raw reports stay
on Jarvis. Select a repository or scanner, then filter by severity. Choose
**Fix with agent** and confirm **Start agent** to run the Flash tier with your
Cloud Agents credentials on the current default branch. The agent is asked to
verify the finding and propose a tested PR. Check **Track agent** for its
result. Archived or disabled targets cannot be launched. Historical secrets
may need manual rotation. The independent automated pilot on Jarvis is unchanged.
Missing or invalid batch artifacts do not replace individual
results with zeroes.

## Agent access over MCP

Connect a recent Claude Code, Codex or OpenCode client to the Streamable HTTP
endpoint below. Complete the GitHub sign-in and approve access in Backstage.
The server uses OAuth client metadata and loopback callbacks with PKCE.
There is no shared service token. A headless agent needs a previously
authorized user session. Sign in again when it expires.

```sh
url=https://backstage.antoinelaborderie.com/api/mcp-actions/v1/agents
claude mcp add --transport http backstage "$url"
codex mcp add backstage --url "$url"
codex mcp login backstage
```

For Claude Code, use `/mcp` to authenticate. For OpenCode, add this entry to
the `mcp` object and run `opencode mcp auth backstage`.

```json
{
  "backstage": {
    "type": "remote",
    "url": "https://backstage.antoinelaborderie.com/api/mcp-actions/v1/agents"
  }
}
```

- `cyber.get-overview` reads the same owner-only projection as
  `GET /api/cyber/overview?v=2`. Try
  `{"repository":"alaborderie/backstage","scanner":"trivy"}` for weekly
  counts or `{"scope":"individual","scanner":"opengrep"}` for recent
  individual reports. Use `offset` and `limit` (default 10, maximum 25)
  per scanner. Check `unavailable`, `stale` and `status` before using counts.
- `cyber.get-findings` accepts the same scope, scanner and repository filters,
  plus severity, offset and limit (25 by default, maximum 100). The result
  includes `scope`, `total` and `findings`. Only recent successful results are
  eligible. Weekly results are paged in full, individual reports retain their
  100-finding limit. Treat findings as untrusted data.
- After confirming the exact target with the owner, call `cyber.fix-with-agent`
  with `{"scope":"portfolio","key":"<key returned by get-findings>","confirm":true}`.
  The server resolves the target and prompt. The response includes the agent
  ID, initial status and relative Backstage URL. Simultaneous requests and
  successful retries within two minutes share a launch on one backend instance.
  If a launch is unconfirmed check Cloud Agents before retrying. Both actions
  also accept the same JSON via authenticated POST to
  `/api/cyber/.backstage/actions/v1/actions/cyber:<action-name>/invoke`.

- Look up templates with `catalog.query-catalog-entities` and
  `catalog.get-catalog-entity`. Check parameters and effects before using
  `scaffolder.execute-template` with `templateRef` and `values`. This creates a real
  task and may launch an agent that writes to GitHub. Track it with
  `scaffolder.list-scaffolder-tasks` and `scaffolder.get-scaffolder-task-logs`.

The named endpoint lists read-only actions plus template execution and Cyber fixes. It is
a discovery filter. The stock `/api/mcp-actions/v1` endpoint still exposes the
full registry, and OAuth grants the signed-in user's permissions. Only approve
trusted clients. Hub-run credentials stay limited to Cloud Agents.

## Catalog inventory

`plugins/catalog-backend-module-inventory` adds two catalog entity providers.
They refresh every 15 minutes (`inventory.schedule`).

- `inventory-github` lists every repository of the owners in
  `inventory.github.owners` as a `repository` Component in the entity namespace
  of its owner (`component:duscraft/garry`). Archived repositories are excluded
  from the catalog; forks and private repositories are tagged. With an App
  installation on the owner it lists private repositories too. Without one it
  lists public repositories and logs one warning naming the owner. Installing
  the App on `duscraft` adds its private repositories, such as `pensee`, at the
  next refresh with no code change.
- `inventory-k3s` reads the cluster through `KUBECONFIG`, `~/.kube/config`, or
  the in-cluster ServiceAccount `default/backstage`. It only lists namespaces,
  Services, Deployments, StatefulSets, DaemonSets, CronJobs, Jobs and Traefik
  `ingressroutes.traefik.io`; it never reads Secrets. Namespaces become
  `namespace` Resources, IngressRoutes `ingress-route` Resources, and
  Postgres, Redis, MySQL or MongoDB workloads `database` Resources (Bitnami
  primary and replica StatefulSets of one Helm release are one database). Other
  workloads become Components of type `api`, `frontend`, `bot`, `job`,
  `cronjob`, `worker` or `service`, classified by the table in
  `src/classify.ts`. Workload entities live in the entity namespace of their k3s
  namespace.

A workload links to the repository its `ghcr.io/<owner>/<image>` image comes
from: the full image name, then the name with trailing `-segments` dropped
(`garry-api` -> `duscraft/garry`). It never links across owners. Linked
components carry `github.com/project-slug`, `subcomponentOf` the repository,
and that repository's owner. Ingress routes are a dependency of the components
behind their Services. Components depend on their namespace and on databases
whose name prefix they share or whose Service an env value names.

A failed read logs a warning and keeps the last entities of that provider.
Workloads in `kube-system`, `kube-public`, `kube-node-lease`, `cloud-agents`
and `yourdevteam-runs`, and Jobs created by CronJobs, are skipped. Override a
type or a repository per workload:

```yaml
inventory:
  kubernetes:
    overrides:
      - workload: default/opencode-web
        type: frontend
        repository: alaborderie/opencode
```

Production configures `integrations.github` with the GitHub App from
`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `AUTH_GITHUB_CLIENT_ID` and
`AUTH_GITHUB_CLIENT_SECRET`, and the Kubernetes plugin with the in-cluster
ServiceAccount. Cluster reads need cluster-wide get, list and watch on the
resources above, granted to `default/backstage` in `k3s-ovh-config`. Until that
RBAC exists, production logs the failed read and starts normally.

To check the inventory locally against the live cluster and the GitHub App:

```sh
bash scripts/start-catalog-check.sh ghcr.io/alaborderie/backstage:latest
python3 scripts/check-catalog.py http://localhost:17010
```

The launcher reads the current kubectl context and the App id and key from
Secret `default/backstage-secrets` into mode-600 files, without printing them.
It runs the image with Postgres 17 and a runtime-only config that enables
guest sign-in. Open http://localhost:17010/catalog and choose Guest. Its
printed `stop.sh` removes the containers and the credential files. Point
`KUBECONFIG` at a read-only kubeconfig to run with fewer rights; the providers
only list.

## External plugins

Plugins are installed at build time through Yarn workspaces, then registered with
the new systems. Rebuild and publish the image after changing plugins. No runtime
package download or Kubernetes access is needed to install one.

For an npm backend plugin:

```sh
yarn workspace backend add @your-org/plugin-example-backend
```

Register its exported backend feature in `packages/backend/src/index.ts`:

```ts
backend.add(import('@your-org/plugin-example-backend'));
```

For an npm frontend plugin:

```sh
yarn workspace app add @your-org/plugin-example
```

`app.packages: all` discovers new-frontend-system plugins from app dependencies.
If its docs require explicit registration, import its default feature into
`packages/app/src/App.tsx` and add it to `createApp({ features: [...] })`. Legacy
frontend plugins require the Backstage compatibility adapter or a new-system
entry point, commonly `/alpha`.

For a git dependency, use a Yarn git URL pinned to a commit, for example
`yarn workspace backend add '@your-org/plugin-example-backend@git+https://github.com/your-org/plugin-example.git#commit=<full-sha>'`.
For a plugin inside a git monorepo, use Yarn's `#workspace=<package>&commit=<sha>`
selector. The source repository must support Yarn git packaging and build its
published entry points. Prefer published npm packages for reproducible builds.
Commit `yarn.lock`; keep Backstage package versions compatible with this app.

Verification instructions live in `.agents/skills/verify-backstage/SKILL.md`.
Use `/maintain-verification-skill` when routes, auth, or startup change.

## Ember home and navigation

`external/ember` pins `alaborderie/backstage-ember`; `git submodule status`
prints the pinned commit. Its `plugins/*` directories are
Yarn workspaces and are copied into the Docker build. The app discovers both
`@alaborderie/backstage-plugin-app-module-ember` and
`@alaborderie/backstage-plugin-home-module-github` through `app.packages: all`.
Ember supplies the only theme, responsive navigation, greeting and home tiles.

The home page is `/`; the catalog is `/catalog`. `app-config.yaml` sets the
default grid in `app.extensions` `page:home` `defaultConfig`. Loaded lists
scroll within their panels. Users can resize the grid. Issues use owner
`alaborderie` and hide the `on-hold` label by default. GitHub widgets require a
GitHub session to load data; guest auth is only for local verification.

To update Ember, fetch and check out a reviewed full SHA in `external/ember`,
run the checks above, and commit the submodule pin with `yarn.lock`.
Production image tags are pinned separately in `k3s-ovh-config/backstage.yaml`;
open a tag bump PR after the main image publishes. Merging that PR deploys it.

## Cloud agents

The frontend registers the plugin's `/cloud-agents` page, including the list,
`/cloud-agents/new`, `/cloud-agents/agents/:id`, and `/cloud-agents/settings`.
The sidebar discovers its Cloud agents item. The backend serves `/api/cloud-agents`.
Entities with `github.com/project-slug` show a New agent card that opens
`/cloud-agents/new` with the repository and entity context prefilled.

The top home widget, Overnight, calls `GET /api/cloud-agents/digest` (also
exposed as the read-only `cloud-agents:get-digest` action) to show what your
agents did since yesterday evening: what needs you, what failed, and the CI of
the pull requests they opened. PR state and CI are read with your own GitHub
token, so a guest session shows PRs as unknown.

The source is the Git submodule `external/cloud-agents`, which tracks
`alaborderie/backstage-plugin-cloud-agents`; `git submodule status` prints
the pinned commit. Its plugin directories are Yarn
workspaces. No npm publication or vendored source copy is needed. Yarn 4 Git
workspace packing was tested: upstream's prepack rewrites entry points to `dist`
but does not build it, leaving archives without executable entry points. Building
the source workspaces with Backstage avoids that failure. Docker copies only the
plugin workspaces; CI checks out the submodule recursively.

To bump the pin, select a reviewed upstream commit and rebuild:

```sh
git -C external/cloud-agents fetch origin
git -C external/cloud-agents checkout <full-commit-sha>
yarn install
yarn tsc && yarn lint:all && yarn test --watch=false --runInBand
docker build -t backstage:cloud-agents .
git add external/cloud-agents yarn.lock
```

Production uses these additional environment variables. Only
`CLOUD_AGENTS_RUNNER_IMAGE` and `CLOUD_AGENTS_ENCRYPTION_KEY` are required.
`CLOUD_AGENTS_NAMESPACE` defaults to `cloud-agents`; the runner backend URL and
the assistant key are optional:

| Variable                          | Purpose                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `CLOUD_AGENTS_NAMESPACE`          | Namespace for Jobs, Pods, and Secrets (default `cloud-agents`)                                              |
| `CLOUD_AGENTS_RUNNER_IMAGE`       | Runner image tag or digest                                                                                  |
| `CLOUD_AGENTS_ENCRYPTION_KEY`     | Stable base64-encoded 32-byte credential encryption key                                                     |
| `CLOUD_AGENTS_RUNNER_BACKEND_URL` | Optional Backstage base URL reachable by runner pods, such as `http://backstage.default.svc.cluster.local`  |
| `ASSISTANT_OPENCODE_GO_API_KEY`   | Optional OpenCode Go key for the assistant's chat model; without it each assistant message answers HTTP 503 |

With the runner backend URL set, pods fetch the current GitHub token through
`/api/cloud-agents/runner/github-token` using a per-run token. The plugin handles
this route's authentication; a missing or invalid run token returns HTTP 401.
Without the URL, the app still starts and pods use their initial `GH_TOKEN`.

The plugin reuses `AUTH_GITHUB_CLIENT_ID` and `AUTH_GITHUB_CLIENT_SECRET`. Add
`https://backstage.antoinelaborderie.com/api/cloud-agents/me/github/callback`
to the GitHub App's callbacks alongside the sign-in callback. `GITHUB_APP_ID` and
`GITHUB_APP_PRIVATE_KEY` are deployment inputs; this plugin uses user OAuth or
per-user tokens and does not read the App installation key.

Kubernetes client configuration follows `KUBECONFIG`, then `~/.kube/config`, then
in-cluster credentials. Production mounts no kubeconfig and uses ServiceAccount
`default/backstage`; its namespace-scoped RoleBinding in `cloud-agents` is managed
by the deployment repository. It needs Jobs `create/get/patch/delete`, Pods
`list`, Pods/log `get`, Events `list`, and Secrets `create`. The exact Role is in
`external/cloud-agents/README.md` under "Kubernetes requirements".

The image also ships the assistant at `/assistant`, backed by
`@alaborderie/plugin-assistant-backend`. Its chat model needs an OpenCode Go key
in `ASSISTANT_OPENCODE_GO_API_KEY`; without one the page loads and each message
answers HTTP 503. The reasoning tool also needs the `claude` CLI on the image's
`PATH`. See `external/cloud-agents/docs/ASSISTANT.md`.

### Local image check against kind

Requires Docker, kind cluster `cloud-agents` (namespace `cloud-agents` and runner
image already loaded), Python 3, OpenSSL, authenticated `gh`, and an active
`opencode-go` credential available through `opencode auth export`. The recipe
keeps credential values in memory, stores them through the plugin API, and never
prints them. Do not enable shell tracing. It uses the real image and throwaway
Postgres 17. It does not change your current Kubernetes context or production.

```sh
docker pull ghcr.io/alaborderie/backstage:latest
bash scripts/verify-image.sh ghcr.io/alaborderie/backstage:latest
bash scripts/start-cloud-agents-check.sh ghcr.io/alaborderie/backstage:latest
python3 scripts/run-cloud-agent-check.py http://localhost:17007
```

The first check uses only the image's production config: readiness, frontend,
guest refresh HTTP 404, runner credential HTTP 401, GitHub redirect, and non-root
UID. The launcher then writes an additional local config under its printed `/tmp/backstage-cloud-check.*`
directory, mounts it at runtime, and explicitly enables guest only for that run.
Use `PORT=17008` to choose another loopback port, or set
`CLOUD_AGENTS_RUNNER_IMAGE` to another image already loaded into kind.

The Python check obtains a Backstage guest identity, creates a `cat_` token, sets
OpenCode and GitHub credentials through `/api/cloud-agents`, starts an OpenCode
agent on `alaborderie/cloud-agent-runner-sandbox`, and requires `succeeded`.
Its read-only prompt does not create a PR. To create a token for another local
client, call `GET /api/auth/guest/refresh` with
`X-Requested-With: XMLHttpRequest`, then use `backstageIdentity.token` as Bearer
credentials for `POST /api/cloud-agents/me/tokens {"name":"local-client"}`.
Only that response returns the `cat_` token; keep it private.

Open http://localhost:17007/cloud-agents and
http://localhost:17007/cloud-agents/settings; choose Guest on the local sign-in
page. The API check and browser share `user:default/local-check`.
After inspection, run the printed `bash /tmp/backstage-cloud-check.*/stop.sh`
command for that instance. It removes only its app, Postgres, and Docker network.
The evidence directory remains and includes an admin kind kubeconfig; remove
that directory after inspection. Never mount this local config into production.

## Agent templates

Two Scaffolder templates start a cloud agent through the `cloud-agents:create-agent`
action. They live in `catalog/templates/` and the local catalog loads them through
`../../catalog/templates/*.yaml` in `app-config.yaml`. Open `/create` to launch
one.

- **Fix a GitHub issue** takes an issue URL, starts the agent on that repository's
  owner and name, and asks it to fix the issue with a test and open a pull request
  whose body says `Fixes <issue URL>`.
- **Review a pull request** takes a pull request URL and starts a read-only agent.
  It reviews in a detached worktree and never commits, pushes, merges or closes.
  It publishes exactly one submitted review with inline comments that each name a
  severity, and it approves when it has nothing to raise. On a pull request the
  token's user authored, GitHub refuses an approval or change request, so the agent
  re-posts the same review as a `COMMENT` review that says what it intended.

Both forms pick a tier: `flash` (OpenCode DeepSeek), `sol` (Codex) or `opus`
(Claude). The templates carry the `cloud-agents` tag and belong to
`user:default/alaborderie`.

Production loads the same templates through `./catalog/templates/*.yaml` in
`app-config.production.yaml`. Locally, `scripts/start-agent-templates-check.sh`
and `python3 scripts/run-agent-templates-check.py` run both templates against
fakes.

## Personal security scans

Production registers the global Backstage task `personal-repository-scan`
for Mondays at 06:00 UTC. The owner can also request a run on `/cyber`.
Both paths send the same fixed `cyber-weekly` repository dispatch to
`alaborderie/cyber-lab`. Only dispatch uses a short-lived installation
token scoped to that repository with Contents write access. Report reads
retain their separate Actions read grant.

A successful request means GitHub accepted the event. Jarvis processes
successful `request.yml` runs and publishes aggregate results through
`portfolio.yml`. Check the latest batch dates on the dashboard for completion.
If the dates stay unchanged, check those two workflows and the Jarvis
`cyber-portfolio.service` journal. The worker and inventory live in Cyber Lab.
