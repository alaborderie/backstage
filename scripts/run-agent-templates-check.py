#!/usr/bin/env python3
"""Runs the two cloud-agent Scaffolder templates against a local fake backend.

    python3 scripts/run-agent-templates-check.py http://localhost:17107 <dir>

`<dir>` is the directory printed by scripts/start-agent-templates-check.sh: it
holds the fake env (`env`, `kubeconfig`, `jobs/`, `secrets/`) and receives a
`proof/` folder with every response body this check relies on.

The check creates one Scaffolder task per template, reads the agent id from the
task output links, checks the agent object, the Job the plugin created in the
fake cluster, the prompt that Job mounts, and that the fake run ends with a
pull request. Credential values are never printed or saved.

Where the prompt lives: docs/API.md's agent object has no prompt field and the
Job only passes `--prompt-file /var/run/cloud-agent/prompt/prompt.md`; the
plugin puts the rendered prompt in the run's Kubernetes Secret, and the fake
redacts recorded Secrets on disk. So this check reads the prompt keys from the
recorded Secret under `<dir>/secrets/`, then reads the live Secret from the
fake Kubernetes API (127.0.0.1 only, dummy token from `<dir>/kubeconfig`) to
require the exact issue/PR URL and, for the review, `Never commit`, the three
review events, the 422 fallback wording, and the absence of `PENDING`.

Python 3 stdlib only.
"""
import base64
import glob
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = ''
DIR = ''
PROOF = ''
REPO = 'alaborderie/cloud-agent-runner-sandbox'
FAKE_PR_URL = f'https://github.com/{REPO}/pull/4242'
ISSUE_URL = f'https://github.com/{REPO}/issues/1'
PR_URL = f'https://github.com/{REPO}/pull/2'
PROMPT_FILE_ARG = '/var/run/cloud-agent/prompt/prompt.md'

# Deliberately fake values: only the local fake APIs ever see them.
OPENCODE_FAKE_VALUE = 'local-fake-opencode-key'
GITHUB_FAKE_VALUE = 'local-fake-github-token'

TEMPLATES = [
    {
        'name': 'fix-github-issue',
        'title': f'Fix {REPO}#1',
        'values': {'issueUrl': ISSUE_URL, 'tier': 'flash', 'base': 'main'},
        'url': ISSUE_URL,
        'words': [],
        'base': 'main',
    },
    {
        'name': 'review-pull-request',
        'title': f'Review {REPO}#2',
        'values': {'prUrl': PR_URL, 'tier': 'flash'},
        'url': PR_URL,
        'words': [
            'Never commit', 'APPROVE', 'REQUEST_CHANGES', 'COMMENT',
            'event', 'GitHub refused'],
        'forbidden': ['PENDING'],
        'base': 'main',
    },
]


class CheckError(Exception):
    pass


def fail(step, detail=''):
    raise CheckError(f'{step}' + (f': {detail}' if detail else ''))


def request(method, path, body=None, token=None, allow404=False, headers=None):
    url = f'{BASE}/api/{path}'
    headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        **(headers or {}),
    }
    if token:
        headers['Authorization'] = f'Bearer {token}'
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        if allow404 and error.code == 404:
            return None
        detail = error.read().decode('utf-8', 'replace')[:400]
        raise CheckError(
            f'HTTP {method} /api/{path} -> {error.code} {detail}') from None
    except urllib.error.URLError as error:
        raise CheckError(
            f'HTTP {method} /api/{path} -> {error.reason}') from None


def save(name, value):
    path = os.path.join(PROOF, name)
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(value, handle, indent=2, sort_keys=True)
        handle.write('\n')
    return path


def save_text(name, text):
    path = os.path.join(PROOF, name)
    with open(path, 'w', encoding='utf-8') as handle:
        handle.write(text)
    return path


def guest_token():
    guest = request(
        'GET', 'auth/guest/refresh',
        headers={'X-Requested-With': 'XMLHttpRequest'})
    token = (guest.get('backstageIdentity') or {}).get('token')
    if not token:
        fail('guest sign-in', 'no backstageIdentity.token')
    return token


def store_credentials(token):
    # Never print or save the request bodies or the responses of these calls.
    request('PUT', 'cloud-agents/me/credentials/opencode',
            {'value': OPENCODE_FAKE_VALUE}, token)
    request('PUT', 'cloud-agents/me/credentials/github',
            {'value': GITHUB_FAKE_VALUE}, token)
    print('credentials: dummy OpenCode and GitHub values stored', flush=True)


def wait_for_templates(token):
    found = {}
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        for name in (template['name'] for template in TEMPLATES):
            if name in found:
                continue
            entity = request(
                'GET', f'catalog/entities/by-name/template/default/{name}',
                token=token, allow404=True)
            if entity:
                found[name] = entity
                save(f'catalog-{name}.json', entity)
        if len(found) == len(TEMPLATES):
            print('catalog: both templates are served', flush=True)
            return
        time.sleep(1)
    missing = ', '.join(
        template['name'] for template in TEMPLATES
        if template['name'] not in found)
    fail('catalog templates', f'timed out waiting for: {missing}')


def task_events(task_id, token):
    events = request(
        'GET', f'scaffolder/v2/tasks/{task_id}/events', token=token)
    if isinstance(events, dict):
        events = events.get('events') or []
    return events or []


def run_task(template, token):
    name = template['name']
    created = request(
        'POST', 'scaffolder/v2/tasks',
        {
            'templateRef': f'template:default/{name}',
            'values': template['values'],
        },
        token)
    task_id = created.get('id')
    if not task_id:
        fail(f'{name} task', 'the create call returned no id')
    save(f'task-{name}-create.json', created)
    print(f'{name}: task {task_id}', flush=True)

    deadline = time.monotonic() + 120
    task = {}
    status = ''
    while time.monotonic() < deadline:
        task = request(
            'GET', f'scaffolder/v2/tasks/{task_id}', token=token)
        raw_status = task.get('status')
        status = raw_status if isinstance(raw_status, str) else 'unknown'
        if status in ('completed', 'failed', 'cancelled', 'skipped'):
            break
        time.sleep(1)
    save(f'task-{name}-status.json', task)
    events = task_events(task_id, token)
    save(f'task-{name}-events.json', events)
    if status != 'completed':
        messages = [
            str((event.get('body') or {}).get('message', ''))
            for event in events[-6:]
        ]
        fail(f'{name} task', f'{status or "timeout"}: ' + ' | '.join(messages))

    output = None
    if isinstance(task.get('status'), dict):
        output = task['status'].get('output')
    if not output:
        completions = [
            event for event in events if event.get('type') == 'completion']
        if completions:
            output = (completions[-1].get('body') or {}).get('output')
    if not output:
        fail(f'{name} task output', 'no output links in the task or its events')
    save(f'task-{name}-output.json', output)

    links = output.get('links') or []
    agent_url = next(
        (str(link.get('url')) for link in links
         if '/cloud-agents/agents/' in str(link.get('url'))),
        None)
    match = re.search(r'/cloud-agents/agents/(ag_[0-9a-f]+)$', agent_url or '')
    if not match:
        fail(f'{name} task output', f'no agent link in {links}')
    return match.group(1)


def find_job(agent_id):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        for path in sorted(glob.glob(os.path.join(DIR, 'jobs', '*.json'))):
            with open(path, encoding='utf-8') as handle:
                job = json.load(handle)
            labels = (job.get('metadata') or {}).get('labels') or {}
            if labels.get('cloud-agents/agent-id') == agent_id:
                return job
        time.sleep(0.5)
    fail('Job record', f'no file in {DIR}/jobs names {agent_id}')


def flag(args, name):
    try:
        return args[args.index(name) + 1]
    except (ValueError, IndexError):
        return None


def check_job(template, agent_id, job):
    name = template['name']
    metadata = job.get('metadata') or {}
    job_name = metadata.get('name') or ''
    labels = metadata.get('labels') or {}
    if labels.get('cloud-agents/agent-id') != agent_id:
        fail(f'{name} Job', 'agent-id label does not match the agent')
    managed_by = labels.get('app.kubernetes.io/managed-by')
    if managed_by != 'backstage-plugin-cloud-agents':
        fail(f'{name} Job', 'not managed by the cloud-agents plugin')
    spec = (job.get('spec') or {}).get('template') or {}
    pod_spec = spec.get('spec') or {}
    containers = pod_spec.get('containers') or []
    if not containers:
        fail(f'{name} Job', 'no container')
    container = containers[0]
    args = container.get('args') or []
    if flag(args, '--repo') != REPO:
        fail(f'{name} Job', f'--repo is {flag(args, "--repo")!r}')
    if flag(args, '--base') != template['base']:
        fail(f'{name} Job', f'--base is {flag(args, "--base")!r}')
    if flag(args, '--harness') != 'opencode':
        fail(f'{name} Job', f'--harness is {flag(args, "--harness")!r}')
    if flag(args, '--prompt-file') != PROMPT_FILE_ARG:
        fail(f'{name} Job', 'no prompt file argument')
    env_names = {
        entry.get('name')
        for entry in container.get('env') or [] if isinstance(entry, dict)}
    if 'CLOUD_AGENT_RUN_ID' not in env_names:
        fail(f'{name} Job', 'no CLOUD_AGENT_RUN_ID env')
    volumes = pod_spec.get('volumes') or []
    prompt_volume = next(
        (volume for volume in volumes if volume.get('name') == 'prompt'), None)
    prompt_secret = (prompt_volume or {}).get('secret') or {}
    if prompt_secret.get('secretName') != job_name:
        fail(f'{name} Job', 'the prompt volume does not mount the run Secret')
    items = prompt_secret.get('items') or []
    if not any(item.get('key') == 'prompt.md' for item in items):
        fail(f'{name} Job', 'the prompt volume has no prompt.md item')
    return job_name


def recorded_secret(job_name):
    safe = re.sub(r'[^A-Za-z0-9._-]', '_', job_name)
    path = os.path.join(DIR, 'secrets', f'{safe}.json')
    if not os.path.exists(path):
        return None
    with open(path, encoding='utf-8') as handle:
        return json.load(handle)


def kube_access():
    with open(os.path.join(DIR, 'env'), encoding='utf-8') as handle:
        env = handle.read()
    match = re.search(r'^KUBE_URL=(\S+)$', env, re.M)
    if not match:
        fail('fake kube URL', f'no KUBE_URL in {DIR}/env')
    url = match.group(1).rstrip('/')
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'http' or parsed.hostname not in (
            '127.0.0.1', 'localhost', '::1'):
        fail('fake kube URL', f'refusing a non-loopback host: {url}')
    with open(os.path.join(DIR, 'kubeconfig'), encoding='utf-8') as handle:
        kubeconfig = handle.read()
    token = re.search(r'^[ \t]*token:[ \t]*(\S+)[ \t]*$', kubeconfig, re.M)
    if not token:
        fail('fake kubeconfig', 'no token')
    return url, token.group(1)


def live_prompt(job):
    name = (job.get('metadata') or {}).get('name') or ''
    namespace = (job.get('metadata') or {}).get('namespace') or 'cloud-agents'
    url, token = kube_access()
    req = urllib.request.Request(
        f'{url}/api/v1/namespaces/{namespace}/secrets/{name}',
        headers={'Authorization': f'Bearer {token}'})
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            secret = json.load(response)
    except (urllib.error.HTTPError, urllib.error.URLError) as error:
        fail('fake cluster Secret', f'GET secret {name}: {error}')
    data = secret.get('data') or {}
    encoded = data.get('prompt.md')
    if not encoded:
        fail('fake cluster Secret', f'secret {name} has no prompt.md')
    return base64.b64decode(encoded).decode('utf-8'), sorted(data)


def check_prompt(template, job, job_name):
    name = template['name']
    recorded = recorded_secret(job_name)
    if recorded is not None:
        keys = sorted((recorded.get('data') or {}).keys())
        if 'prompt.md' not in keys:
            fail(f'{name} recorded Secret', f'no prompt.md in {keys}')
        save(f'secret-{name}-redacted.json', recorded)
    prompt, keys = live_prompt(job)
    save_text(f'prompt-{name}.md', prompt)
    save(f'prompt-{name}-keys.json', {
        'job': job_name,
        'keys': keys,
        'sha256': hashlib.sha256(prompt.encode()).hexdigest(),
        'source': 'live Secret from the fake Kubernetes API',
    })
    needles = [template['url'], *template['words']]
    for needle in needles:
        if needle not in prompt:
            fail(f'{name} prompt', f'missing {needle!r}')
    for forbidden in template.get('forbidden') or []:
        if forbidden in prompt:
            fail(f'{name} prompt', f'still contains {forbidden!r}')


def wait_for_agent(template, agent_id, token):
    name = template['name']
    deadline = time.monotonic() + 90
    agent = {}
    while time.monotonic() < deadline:
        agent = request(
            'GET', f'cloud-agents/agents/{agent_id}', token=token)
        if agent.get('status') in (
                'succeeded', 'failed', 'stopped', 'needs_input'):
            break
        time.sleep(1)
    save(f'agent-{name}-final.json', agent)
    status = agent.get('status')
    if status != 'succeeded':
        runs = agent.get('runs') or []
        detail = status or 'timeout'
        if runs:
            detail += f' (last run: {runs[-1].get("status")}, ' \
                      f'error: {runs[-1].get("error")})'
        fail(f'{name} agent', detail)
    if agent.get('prUrl') != FAKE_PR_URL:
        fail(f'{name} agent', f'prUrl is {agent.get("prUrl")!r}')
    return agent


def main():
    global BASE, DIR, PROOF
    if len(sys.argv) < 3:
        print('usage: run-agent-templates-check.py <base url> <dir>',
              file=sys.stderr)
        return 2
    BASE = sys.argv[1].rstrip('/')
    DIR = os.path.abspath(sys.argv[2])
    PROOF = os.path.join(DIR, 'proof')
    os.makedirs(PROOF, exist_ok=True)

    token = guest_token()
    store_credentials(token)
    wait_for_templates(token)

    for template in TEMPLATES:
        name = template['name']
        agent_id = run_task(template, token)
        agent = request(
            'GET', f'cloud-agents/agents/{agent_id}', token=token)
        save(f'agent-{name}-start.json', agent)
        if agent.get('repo') != REPO:
            fail(f'{name} agent', f'repo is {agent.get("repo")!r}')
        if agent.get('title') != template['title']:
            fail(f'{name} agent', f'title is {agent.get("title")!r}')
        job = find_job(agent_id)
        save(f'job-{name}.json', job)
        job_name = check_job(template, agent_id, job)
        check_prompt(template, job, job_name)
        agent = wait_for_agent(template, agent_id, token)
        print(
            f'PASS {name} agent={agent_id} status={agent.get("status")} '
            f'prUrl={agent.get("prUrl")}', flush=True)

    print('ALL PASS', flush=True)
    print(f'proof: {PROOF}', flush=True)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except CheckError as error:
        print(f'FAIL {error}', flush=True)
        sys.exit(1)
    except Exception as error:  # noqa: BLE001 - the failing step is the point
        print(f'FAIL unexpected: {error!r}', flush=True)
        sys.exit(1)
