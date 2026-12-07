#!/usr/bin/env bash
# Starts a local Backstage backend against fake Kubernetes and GitHub APIs so
# the two cloud-agent Scaffolder templates can be run end to end. Everything
# listens on 127.0.0.1; no cluster, no GitHub account, no real credential.
#
#   bash scripts/start-agent-templates-check.sh
#   python3 scripts/run-agent-templates-check.py http://localhost:17107 <dir>
#   bash <dir>/stop.sh
#
# The backend only serves the UI when packages/app/dist exists; this script
# never builds it, so `url` answering 404 in a browser is expected.
set -euo pipefail
set +x

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_root"

port=${PORT:-17107}
umask 077
dir=$(mktemp -d "${TMPDIR:-/tmp}/backstage-agent-templates.XXXX")

# The fake writes kubeconfig, env (KUBE_URL, GITHUB_API_URL), and one JSON file
# per created Job and Secret under dir/jobs and dir/secrets.
python3 scripts/fake-cloud-agents-env.py --dir "$dir" \
  > "$dir/fake.log" 2>&1 &
fake_pid=$!

for _ in $(seq 1 100); do
  if grep -q '^KUBE_URL=' "$dir/env" 2>/dev/null &&
    grep -q '^GITHUB_API_URL=' "$dir/env" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
kube_url=$(sed -n 's/^KUBE_URL=//p' "$dir/env" 2>/dev/null || true)
github_url=$(sed -n 's/^GITHUB_API_URL=//p' "$dir/env" 2>/dev/null || true)
if [ -z "$kube_url" ] || [ -z "$github_url" ]; then
  echo "fake-cloud-agents-env.py did not write dir/env" >&2
  cat "$dir/fake.log" >&2 || true
  exit 1
fi

# Runtime-only config: guest sign-in, the check port, and fake endpoints. The
# guest provider loads only because auth.providers.guest is set in this file.
cat > "$dir/app-config.local-check.yaml" <<YAML
app:
  baseUrl: http://localhost:$port
backend:
  baseUrl: http://localhost:$port
  listen: 127.0.0.1:$port
  cors:
    origin: http://localhost:$port
    methods: [GET, HEAD, PATCH, POST, PUT, DELETE]
    credentials: true
  auth:
    keys:
      - secret: $(openssl rand -base64 32)
auth:
  providers:
    guest:
      dangerouslyAllowOutsideDevelopment: true
      userEntityRef: user:default/alaborderie
cloudAgents:
  runnerImage: cloud-agent-runner:local-fake
  encryptionKey: $(openssl rand -base64 32)
  namespace: cloud-agents
  pollIntervalMs: 500
  github:
    apiBaseUrl: $github_url
inventory:
  github:
    owners: []
  kubernetes:
    owner: user:default/alaborderie
YAML

export KUBECONFIG="$dir/kubeconfig"
export AUTH_GITHUB_CLIENT_ID=dummy-local-client-id
export AUTH_GITHUB_CLIENT_SECRET=dummy-local-client-secret

yarn workspace backend start \
  --config ../../app-config.yaml \
  --config "$dir/app-config.local-check.yaml" \
  > "$dir/backend.log" 2>&1 &
backend_pid=$!

cat > "$dir/stop.sh" <<SH
#!/usr/bin/env bash
# Stops only the backend and fake environment this check started.
set -u
kill_tree() {
  local parent=\$1 child
  for child in \$(pgrep -P "\$parent" 2>/dev/null || true); do
    kill_tree "\$child"
  done
  kill -TERM "\$parent" 2>/dev/null || true
}
kill_tree $backend_pid
kill -TERM $fake_pid 2>/dev/null || true
for _ in \$(seq 1 50); do
  if ! kill -0 $backend_pid 2>/dev/null && ! kill -0 $fake_pid 2>/dev/null; then
    break
  fi
  sleep 0.1
done
kill -KILL $backend_pid $fake_pid 2>/dev/null || true
echo "Stopped. Logs: $dir/backend.log"
SH
chmod 700 "$dir/stop.sh"
trap 'bash "$dir/stop.sh" >/dev/null 2>&1 || true' ERR
trap 'bash "$dir/stop.sh" >/dev/null 2>&1 || true; exit 130' INT
trap 'bash "$dir/stop.sh" >/dev/null 2>&1 || true; exit 143' TERM

ready=0
for _ in $(seq 1 240); do
  if curl -fsS "http://localhost:$port/.backstage/health/v1/readiness" \
    > "$dir/readiness.json" 2>/dev/null; then
    ready=1
    break
  fi
  if ! kill -0 "$backend_pid" 2>/dev/null; then
    echo "backend exited before readiness; last log lines:" >&2
    tail -n 60 "$dir/backend.log" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$ready" != 1 ]; then
  echo "backend did not become ready within 240s; last log lines:" >&2
  tail -n 60 "$dir/backend.log" >&2 || true
  exit 1
fi

trap - ERR INT TERM
printf 'ready url=http://localhost:%s dir=%s\n' "$port" "$dir"
printf 'check: python3 scripts/run-agent-templates-check.py http://localhost:%s %s\n' \
  "$port" "$dir"
printf 'stop: bash %s/stop.sh\n' "$dir"
