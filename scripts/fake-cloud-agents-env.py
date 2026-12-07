#!/usr/bin/env python3
"""Fake Kubernetes and GitHub APIs for a local end-to-end cloud agent run.

Serves only the calls the cloud-agents backend plugin makes against the
Kubernetes API (Jobs, Secrets, Pods, pod logs, events) plus GitHub's `/user`,
`/repos/<owner>/<name>/pulls/<n>` and
`/repos/<owner>/<name>/commits/<sha>/check-runs` (both gated on a
`Authorization: Bearer` header, for the morning digest). `--checks` picks the
check-run scenario: `failing` (default), `passing`, `pending` or `none`.
Each created Job gets one Pod that reaches Running, prints a runner event
stream (events.v1 schema) ending in `run.finished` with a pull request URL,
then reaches Succeeded with exit code 0.

    python3 scripts/fake-cloud-agents-env.py --dir /tmp/cloud-agents-fake
    KUBECONFIG=/tmp/cloud-agents-fake/kubeconfig kubectl -n cloud-agents get pods

The script writes `DIR/kubeconfig` and `DIR/env`, records created Jobs and
Secrets under `DIR/jobs` and `DIR/secrets` (all credential values redacted),
and logs GitHub request lines to `DIR/github-requests.log`. Python 3 stdlib
only; nothing ever leaves 127.0.0.1.
"""

import argparse
import base64
import copy
import hashlib
import json
import os
import re
import signal
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

NAMESPACE = 'cloud-agents'
CONTAINER_NAME = 'runner'
RUN_ID_ENV = 'CLOUD_AGENT_RUN_ID'
RUN_ID_LABEL = 'cloud-agents/run-id'
DEFAULT_REPO = 'alaborderie/cloud-agent-runner-sandbox'
REPO_PATTERN = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')
HARNESSES = ('claude', 'codex', 'opencode')
CHECK_MODES = ('failing', 'passing', 'pending', 'none')


def now_iso():
    return datetime.now(timezone.utc).isoformat(
        timespec='milliseconds').replace('+00:00', 'Z')


def short_suffix(seed):
    return hashlib.sha1(seed.encode()).hexdigest()[:5]


def pull_head_sha(owner, name, number):
    """Deterministic 40-hex head sha for one fake pull request."""
    return hashlib.sha1(f'{owner}/{name}/{number}'.encode()).hexdigest()


def check_runs_body(mode):
    """The check-runs list the fake GitHub reports for one `--checks` mode."""
    success = {'name': 'lint', 'status': 'completed', 'conclusion': 'success'}
    runs = {
        'failing': [
            dict(success),
            {'name': 'test', 'status': 'completed', 'conclusion': 'failure'},
        ],
        'passing': [
            dict(success),
            {'name': 'test', 'status': 'completed', 'conclusion': 'success'},
        ],
        'pending': [
            dict(success),
            {'name': 'test', 'status': 'in_progress', 'conclusion': None},
        ],
        'none': [],
    }.get(mode, [])
    return {'total_count': len(runs), 'check_runs': runs}


def redacted(body):
    """A deep copy of a Secret with every data/stringData value replaced."""
    copy_of = json.loads(json.dumps(body))
    for field in ('data', 'stringData'):
        values = copy_of.get(field)
        if isinstance(values, dict):
            copy_of[field] = {key: '<redacted>' for key in values}
    return copy_of


def status_error(code, reason, message, details=None):
    body = {
        'kind': 'Status',
        'apiVersion': 'v1',
        'metadata': {},
        'status': 'Failure',
        'message': message,
        'reason': reason,
        'code': code,
    }
    if details:
        body['details'] = details
    return body


class Launch:
    """What the run needs, read from the Job's container args and env."""

    def __init__(self, job):
        template = (job.get('spec') or {}).get('template') or {}
        pod_spec = template.get('spec') or {}
        containers = pod_spec.get('containers') or [{}]
        container = containers[0]
        args = container.get('args') or []
        env = {}
        for entry in container.get('env') or []:
            if isinstance(entry, dict) and 'value' in entry:
                env[entry.get('name')] = entry.get('value')

        def flag(name, default=None):
            try:
                return args[args.index(name) + 1]
            except (ValueError, IndexError):
                return default

        labels = {
            **(job.get('metadata') or {}).get('labels', {}),
            **(template.get('metadata') or {}).get('labels', {}),
        }
        self.run_id = str(
            env.get(RUN_ID_ENV)
            or labels.get(RUN_ID_LABEL)
            or 'local-run-1')
        repo = flag('--repo') or env.get('CLOUD_AGENT_REPO') or DEFAULT_REPO
        if not REPO_PATTERN.match(repo):
            repo = DEFAULT_REPO
        self.repo = repo
        self.base = flag('--base') or env.get('CLOUD_AGENT_BASE') or 'main'
        self.branch = (
            flag('--branch')
            or env.get('CLOUD_AGENT_BRANCH')
            or f'cloud-agent/{self.run_id}')
        harness = flag('--harness') or 'opencode'
        self.harness = harness if harness in HARNESSES else 'opencode'
        self.model = flag('--model') or 'local/fake-model'
        self.effort = flag('--effort') or 'high'


def build_events(launch, pr_number, run_seconds):
    """One run's stdout: a valid events.v1 stream for a successful run."""
    sha = hashlib.sha1(launch.run_id.encode()).hexdigest()
    pr_url = f'https://github.com/{launch.repo}/pull/{pr_number}'
    events = []
    base = datetime.now(timezone.utc)
    step_ms = max(1, int(run_seconds * 1000 / 8))

    def emit(event):
        offset = step_ms * len(events)
        event.update({
            'v': 1,
            'seq': len(events),
            'ts': (base + timedelta(milliseconds=offset)).isoformat(
                timespec='milliseconds').replace('+00:00', 'Z'),
            'run_id': launch.run_id,
        })
        events.append(event)

    tool_name = {'claude': 'Bash', 'codex': 'shell'}.get(
        launch.harness, 'shell')
    emit({
        'type': 'run.started',
        'harness': launch.harness,
        'model': launch.model,
        'effort': launch.effort,
        'repo': launch.repo,
        'base': launch.base,
        'branch': launch.branch,
        'runner_version': '0.1.0-local',
        'harness_version': None,
    })
    emit({
        'type': 'skills.ready',
        'source': 'github.com/alaborderie/claude-plugins',
        'commit': hashlib.sha1(b'local-skills').hexdigest(),
    })
    emit({
        'type': 'workspace.ready',
        'repo': launch.repo,
        'branch': launch.branch,
        'base': launch.base,
        'head_sha': sha,
        'branch_existed': False,
    })
    emit({
        'type': 'session.started',
        'session_id': f'ses_local_{sha[:12]}',
        'model': None,
    })
    emit({
        'type': 'tool.call',
        'call_id': 'call_local_issue',
        'name': tool_name,
        'kind': 'shell',
        'input': {
            'command': f'gh issue view 1 --repo {launch.repo}',
            'workdir': f'/workspace/{launch.repo.split("/")[-1]}',
        },
        'parent_call_id': None,
    })
    emit({
        'type': 'tool.result',
        'call_id': 'call_local_issue',
        'is_error': False,
        'output': '#1 Daily maintenance\n\nKeep the project tidy.\n',
        'truncated': False,
        'parent_call_id': None,
    })
    emit({
        'type': 'assistant.message',
        'text': f'Opened the pull request: {pr_url}',
        'parent_call_id': None,
    })
    emit({
        'type': 'run.finished',
        'status': 'succeeded',
        'exit_code': 0,
        'harness_exit_code': 0,
        'branch': launch.branch,
        'head_sha': sha,
        'pushed': True,
        'pr_url': pr_url,
        'open_questions': [],
        'usage': {
            'input_tokens': 1200,
            'output_tokens': 120,
            'cached_input_tokens': 800,
            'reasoning_tokens': 40,
            'cost_usd': 0,
        },
        'duration_ms': max(1, int(run_seconds * 1000)),
        'error': None,
    })
    return [json.dumps(event, separators=(',', ':')) for event in events]


class Pod:
    def __init__(self, body):
        self.body = body
        self.lines = []
        self.done = False


class Store:
    """Jobs, Secrets and Pods of one fake cluster, plus on-disk records."""

    def __init__(self, root, run_seconds, pr_number):
        self.root = root
        self.run_seconds = run_seconds
        self.pr_number = pr_number
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.jobs = {}
        self.secrets = {}
        self.pods = {}
        self.pod_names_of_job = {}
        self.uid = 0

    def next_uid(self):
        self.uid += 1
        return f'local-uid-{self.uid}'

    def bump(self):
        self.cond.notify_all()

    def record(self, kind, name, body):
        directory = os.path.join(self.root, 'secrets' if kind == 'secret'
                                 else 'jobs')
        os.makedirs(directory, exist_ok=True)
        safe = re.sub(r'[^A-Za-z0-9._-]', '_', name)
        path = os.path.join(directory, f'{safe}.json')
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(body, handle, indent=2, sort_keys=True)
            handle.write('\n')

    def record_job(self, job):
        self.record('job', job['metadata']['name'], job)

    # --- jobs --------------------------------------------------------------
    def create_job(self, body):
        name = (body.get('metadata') or {}).get('name')
        if not name:
            return None, status_error(422, 'Invalid', 'metadata.name is required')
        with self.lock:
            if name in self.jobs:
                return None, status_error(
                    409, 'AlreadyExists', f'jobs.batch "{name}" already exists',
                    {'name': name, 'kind': 'jobs'})
            body.setdefault('apiVersion', 'batch/v1')
            body.setdefault('kind', 'Job')
            metadata = body.setdefault('metadata', {})
            metadata['namespace'] = metadata.get('namespace') or NAMESPACE
            metadata.setdefault('uid', self.next_uid())
            metadata.setdefault('resourceVersion', '1')
            metadata.setdefault('creationTimestamp', now_iso())
            spec = body.setdefault('spec', {})
            spec.setdefault('suspend', False)
            body.setdefault('status', {})
            self.jobs[name] = body
            self.record_job(body)
            self.bump()
            if not spec.get('suspend'):
                self.start_pod(body)
            return body, None

    def patch_job(self, name, patch):
        with self.lock:
            job = self.jobs.get(name)
            if job is None:
                return None, status_error(
                    404, 'NotFound', f'jobs.batch "{name}" not found',
                    {'name': name, 'kind': 'jobs'})
            for key, value in patch.items():
                if key == 'spec' and isinstance(value, dict):
                    job.setdefault('spec', {}).update(value)
                elif key == 'metadata' and isinstance(value, dict):
                    job.setdefault('metadata', {}).update(value)
                else:
                    job[key] = value
            self.record_job(job)
            self.bump()
            if not (job.get('spec') or {}).get('suspend'):
                self.start_pod(job)
            return job, None

    def delete_job(self, name):
        with self.lock:
            job = self.jobs.get(name)
            if job is None:
                return status_error(
                    404, 'NotFound', f'jobs.batch "{name}" not found',
                    {'name': name, 'kind': 'jobs'})
            uid = (job.get('metadata') or {}).get('uid')
            del self.jobs[name]
            for secret_name, secret in list(self.secrets.items()):
                owners = (secret.get('metadata') or {}).get(
                    'ownerReferences') or []
                if any(owner.get('uid') == uid for owner in owners):
                    del self.secrets[secret_name]
            for pod_name in list(self.pod_names_of_job.get(name, [])):
                pod = self.pods.pop(pod_name, None)
                if pod is not None:
                    pod.done = True
            self.pod_names_of_job.pop(name, None)
            self.bump()
            return {'kind': 'Status', 'apiVersion': 'v1', 'metadata': {},
                    'status': 'Success', 'details': {'name': name,
                                                     'kind': 'jobs'}}

    # --- secrets -----------------------------------------------------------
    def create_secret(self, body):
        name = (body.get('metadata') or {}).get('name')
        if not name:
            return None, status_error(422, 'Invalid', 'metadata.name is required')
        with self.lock:
            if name in self.secrets:
                return None, status_error(
                    409, 'AlreadyExists',
                    f'secrets "{name}" already exists',
                    {'name': name, 'kind': 'secrets'})
            body.setdefault('apiVersion', 'v1')
            body.setdefault('kind', 'Secret')
            metadata = body.setdefault('metadata', {})
            metadata['namespace'] = metadata.get('namespace') or NAMESPACE
            metadata.setdefault('uid', self.next_uid())
            metadata.setdefault('resourceVersion', '1')
            metadata.setdefault('creationTimestamp', now_iso())
            if 'stringData' in body:
                data = dict(body.get('data') or {})
                for key, value in (body.get('stringData') or {}).items():
                    data[key] = base64.b64encode(str(value).encode()).decode()
                body['data'] = data
                del body['stringData']
            self.secrets[name] = body
            self.record('secret', name, redacted(body))
            self.bump()
            return body, None

    # --- pods --------------------------------------------------------------
    def pods_of_job(self, job_name):
        return [self.pods[name] for name in self.pod_names_of_job.get(
            job_name, []) if name in self.pods]

    def start_pod(self, job):
        name = job['metadata']['name']
        if self.pods_of_job(name):
            return
        template = (job.get('spec') or {}).get('template') or {}
        labels = dict((template.get('metadata') or {}).get('labels') or {})
        labels.setdefault('job-name', name)
        labels.setdefault('batch.kubernetes.io/job-name', name)
        labels.setdefault('controller-uid', job['metadata'].get('uid', ''))
        pod_spec = copy.deepcopy(template.get('spec') or {})
        containers = pod_spec.get('containers') or []
        if not containers:
            containers = [{'name': CONTAINER_NAME, 'image': 'local/fake'}]
            pod_spec['containers'] = containers
        pod_spec.setdefault('restartPolicy', 'Never')
        image = containers[0].get('image', '')
        pod_name = f"{name}-{short_suffix(name + now_iso())}"
        body = {
            'apiVersion': 'v1',
            'kind': 'Pod',
            'metadata': {
                'name': pod_name,
                'namespace': job['metadata'].get('namespace', NAMESPACE),
                'labels': labels,
                'ownerReferences': [{
                    'apiVersion': 'batch/v1',
                    'kind': 'Job',
                    'name': name,
                    'uid': job['metadata'].get('uid'),
                    'controller': True,
                    'blockOwnerDeletion': True,
                }],
                'creationTimestamp': now_iso(),
            },
            'spec': pod_spec,
            'status': {
                'phase': 'Pending',
                'startTime': now_iso(),
                'containerStatuses': [{
                    'name': CONTAINER_NAME,
                    'image': image,
                    'imageID': '',
                    'ready': False,
                    'restartCount': 0,
                    'state': {'waiting': {'reason': 'ContainerCreating'}},
                }],
            },
        }
        pod = Pod(body)
        self.pods[pod_name] = pod
        self.pod_names_of_job.setdefault(name, []).append(pod_name)
        job.setdefault('status', {})['active'] = 1
        job['status'].setdefault('startTime', now_iso())
        self.record_job(job)
        self.bump()
        launch = Launch(job)
        threading.Thread(
            target=self.run_pod,
            args=(pod, job, launch),
            name=f'pod-{pod_name}',
            daemon=True,
        ).start()

    def run_pod(self, pod, job, launch):
        job_name = job['metadata']['name']
        time.sleep(min(0.25, max(0.05, self.run_seconds / 10)))
        with self.lock:
            if pod not in self.pods.values():
                return
            status = pod.body['status']
            status['phase'] = 'Running'
            status['containerStatuses'][0]['ready'] = True
            status['containerStatuses'][0]['started'] = True
            status['containerStatuses'][0]['state'] = {
                'running': {'startedAt': now_iso()}}
            self.bump()
        lines = build_events(launch, self.pr_number, self.run_seconds)
        spacing = (self.run_seconds / len(lines)) if lines else 0
        for line in lines:
            time.sleep(spacing)
            with self.lock:
                if pod not in self.pods.values():
                    return
                pod.lines.append(line)
                self.bump()
        time.sleep(min(0.1, spacing) if spacing else 0.02)
        with self.lock:
            if pod not in self.pods.values():
                return
            pod.done = True
            finished = now_iso()
            pod.body['status']['phase'] = 'Succeeded'
            pod.body['status']['completionTime'] = finished
            pod.body['status']['containerStatuses'][0]['ready'] = False
            pod.body['status']['containerStatuses'][0]['state'] = {
                'terminated': {
                    'exitCode': 0,
                    'reason': 'Completed',
                    'finishedAt': finished,
                }}
            job = self.jobs.get(job_name)
            if job is not None:
                started = (job.get('status') or {}).get('startTime', finished)
                job['status'] = {
                    'succeeded': 1,
                    'startTime': started,
                    'completionTime': finished,
                    'conditions': [{
                        'type': 'Complete',
                        'status': 'True',
                        'reason': 'CompletionsReached',
                        'message': 'Reached expected number of succeeded pods',
                        'lastProbeTime': None,
                        'lastTransitionTime': finished,
                    }],
                }
                self.record_job(job)
            self.bump()


class QuietHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):  # noqa: D401 - silence request logging
        return

    def read_body(self):
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length else b''
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except ValueError:
            return {}

    def send_json(self, code, body):
        payload = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def send_bytes(self, code, payload, content_type):
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def begin_stream(self, content_type='application/json'):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Transfer-Encoding', 'chunked')
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        self.close_connection = True

    def write_chunk(self, data):
        self.wfile.write(f'{len(data):x}\r\n'.encode() + data + b'\r\n')
        self.wfile.flush()

    def end_stream(self):
        try:
            self.wfile.write(b'0\r\n\r\n')
            self.wfile.flush()
        except OSError:
            pass


class KubeHandler(QuietHandler):
    @property
    def store(self):
        return self.server.store

    def do_GET(self):
        self.dispatch('GET')

    def do_POST(self):
        self.dispatch('POST')

    def do_PATCH(self):
        self.dispatch('PATCH')

    def do_DELETE(self):
        self.dispatch('DELETE')

    def not_found(self, kind, name):
        return self.send_json(404, status_error(
            404, 'NotFound', f'{kind} "{name}" not found',
            {'name': name, 'kind': kind}))

    def dispatch(self, method):
        url = urlparse(self.path)
        path = unquote(url.path)
        query = parse_qs(url.query)
        store = self.store
        try:
            if method == 'GET' and path == '/api':
                return self.send_json(200, {
                    'kind': 'APIVersions', 'versions': ['v1'],
                    'serverAddressByClientCIDRs': []})
            if method == 'GET' and path == '/apis':
                return self.send_json(200, {
                    'kind': 'APIGroupList', 'apiVersion': 'v1',
                    'groups': [{
                        'name': 'batch',
                        'versions': [{'groupVersion': 'batch/v1',
                                      'version': 'v1'}],
                        'preferredVersion': {'groupVersion': 'batch/v1',
                                             'version': 'v1'},
                    }]})
            if method == 'GET' and path == '/version':
                return self.send_json(200, {
                    'major': '1', 'minor': '31', 'gitVersion': 'v1.31.4',
                    'platform': 'linux/amd64'})
            if method == 'GET' and path == '/api/v1':
                return self.send_json(200, self.resource_list('v1', [
                    'pods', 'pods/log', 'secrets', 'events', 'namespaces']))
            if method == 'GET' and path == '/apis/batch/v1':
                return self.send_json(200, self.resource_list(
                    'batch/v1', ['jobs'], group='batch'))
            if method == 'GET' and path == '/openapi/v2':
                # client-go decodes this unconditionally as a protobuf
                # openapi_v2.Document, whatever the response content type.
                # An empty document is valid protobuf and leaves kubectl's
                # client-side validation without per-kind schemas.
                return self.send_bytes(
                    200, b'',
                    'application/com.github.proto-openapi.spec.v2.v1.0+protobuf')
            if method == 'GET' and path == '/openapi/v3':
                return self.send_json(200, {'paths': {}})
            if path.startswith('/openapi'):
                return self.send_json(404, status_error(
                    404, 'NotFound', 'openapi is not served by this fake'))

            match = re.match(r'^/api/v1/namespaces$', path)
            if match and method == 'GET':
                with store.lock:
                    names = sorted({(job.get('metadata') or {}).get(
                        'namespace', NAMESPACE)
                        for job in store.jobs.values()} | {NAMESPACE})
                items = [{
                    'apiVersion': 'v1', 'kind': 'Namespace',
                    'metadata': {'name': name, 'uid': f'ns-{name}',
                                 'resourceVersion': '1',
                                 'creationTimestamp': now_iso()},
                    'status': {'phase': 'Active'},
                } for name in names]
                return self.send_json(200, {
                    'kind': 'NamespaceList', 'apiVersion': 'v1',
                    'metadata': {'resourceVersion': '1'}, 'items': items})
            match = re.match(r'^/api/v1/namespaces/([^/]+)$', path)
            if match and method == 'GET':
                name = match.group(1)
                return self.send_json(200, {
                    'apiVersion': 'v1', 'kind': 'Namespace',
                    'metadata': {'name': name, 'uid': f'ns-{name}',
                                 'resourceVersion': '1',
                                 'creationTimestamp': now_iso()},
                    'status': {'phase': 'Active'},
                })

            match = re.match(
                r'^/api/v1/namespaces/([^/]+)/secrets(?:/([^/]+))?$', path)
            if match:
                return self.secrets(method, match.group(1), match.group(2))
            match = re.match(
                r'^/api/v1/namespaces/([^/]+)/events$', path)
            if match and method == 'GET':
                return self.send_json(200, {
                    'kind': 'EventList', 'apiVersion': 'v1',
                    'metadata': {'resourceVersion': '1'}, 'items': []})
            match = re.match(
                r'^/api/v1/namespaces/([^/]+)/pods/([^/]+)/log$', path)
            if match and method == 'GET':
                return self.pod_log(match.group(2), query)
            match = re.match(
                r'^/api/v1/namespaces/([^/]+)/pods(?:/([^/]+))?$', path)
            if match:
                return self.pods(method, match.group(2), query)
            match = re.match(
                r'^/apis/batch/v1/namespaces/([^/]+)/jobs(?:/([^/]+))?$',
                path)
            if match:
                return self.jobs(method, match.group(2))
            return self.send_json(404, status_error(
                404, 'NotFound', f'no route for {path}'))
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as error:  # pragma: no cover - defensive
            try:
                self.send_json(500, status_error(
                    500, 'InternalError', str(error)))
            except OSError:
                pass

    def resource_list(self, group_version, names, group=None):
        kinds = {'pods/log': 'Pod', 'jobs': 'Job', 'secrets': 'Secret',
                 'events': 'Event', 'pods': 'Pod', 'namespaces': 'Namespace'}
        resources = []
        for name in names:
            entry = {
                'name': name,
                'singularName': name.split('/')[-1].rstrip('s'),
                'namespaced': True,
                'kind': kinds.get(name, name.split('/')[-1].capitalize()),
                'verbs': ['create', 'delete', 'get', 'list', 'patch',
                          'update', 'watch'],
            }
            if group:
                entry['group'] = group
                entry['version'] = group_version.split('/')[1]
            resources.append(entry)
        return {'kind': 'APIResourceList', 'apiVersion': 'v1',
                'groupVersion': group_version, 'resources': resources}

    def jobs(self, method, name):
        store = self.store
        if name:
            if method == 'GET':
                with store.lock:
                    job = store.jobs.get(name)
                return (self.send_json(200, job) if job is not None
                        else self.not_found('jobs.batch', name))
            if method == 'PATCH':
                content_type = (self.headers.get('Content-Type') or '').split(
                    ';')[0].strip()
                if content_type != 'application/merge-patch+json':
                    return self.send_json(415, status_error(
                        415, 'UnsupportedMediaType',
                        f'unsupported patch type {content_type}'))
                job, error = store.patch_job(name, self.read_body())
                return (self.send_json(200, job) if job is not None
                        else self.send_json(404, error))
            if method == 'DELETE':
                self.read_body()
                result = store.delete_job(name)
                code = 200 if result.get('status') == 'Success' else 404
                return self.send_json(code, result)
            return self.send_json(405, status_error(
                405, 'MethodNotAllowed', method))
        if method == 'POST':
            body, error = store.create_job(self.read_body())
            return (self.send_json(201, body) if body is not None
                    else self.send_json(error['code'], error))
        if method == 'GET':
            query_watch = parse_qs(urlparse(self.path).query).get(
                'watch', ['false'])[0] == 'true'
            if query_watch:
                return self.watch('jobs')
            with store.lock:
                items = list(store.jobs.values())
            return self.send_json(200, {
                'kind': 'JobList', 'apiVersion': 'batch/v1',
                'metadata': {'resourceVersion': '1'}, 'items': items})
        return self.send_json(405, status_error(
            405, 'MethodNotAllowed', method))

    def secrets(self, method, namespace, name):
        store = self.store
        if name:
            if method == 'GET':
                with store.lock:
                    secret = store.secrets.get(name)
                return (self.send_json(200, secret) if secret is not None
                        else self.not_found('secrets', name))
            return self.send_json(405, status_error(
                405, 'MethodNotAllowed', method))
        if method == 'POST':
            body, error = store.create_secret(self.read_body())
            return (self.send_json(201, body) if body is not None
                    else self.send_json(error['code'], error))
        if method == 'GET':
            with store.lock:
                items = list(store.secrets.values())
            return self.send_json(200, {
                'kind': 'SecretList', 'apiVersion': 'v1',
                'metadata': {'resourceVersion': '1'}, 'items': items})
        return self.send_json(405, status_error(
            405, 'MethodNotAllowed', method))

    def pods(self, method, name, query):
        store = self.store
        if query.get('watch', ['false'])[0] == 'true':
            return self.watch('pods')
        if name:
            with store.lock:
                pod = store.pods.get(name)
            return (self.send_json(200, pod.body) if pod is not None
                    else self.not_found('pods', name))
        selector = (query.get('labelSelector') or [''])[0]
        terms = []
        for term in selector.split(','):
            if '=' in term:
                key, value = term.split('=', 1)
                terms.append((key.strip(), value.strip()))
        with store.lock:
            items = [pod.body for pod in store.pods.values()
                     if all((pod.body['metadata'].get('labels') or {}).get(
                         key) == value for key, value in terms)]
        return self.send_json(200, {
            'kind': 'PodList', 'apiVersion': 'v1',
            'metadata': {'resourceVersion': '1'}, 'items': items})

    def pod_log(self, pod_name, query):
        store = self.store
        with store.lock:
            pod = store.pods.get(pod_name)
        if pod is None:
            return self.not_found('pods', pod_name)
        follow = (query.get('follow') or ['false'])[0] == 'true'
        self.begin_stream('text/plain')
        index = 0
        try:
            while True:
                with store.cond:
                    if index < len(pod.lines):
                        line = pod.lines[index]
                        index += 1
                    elif pod.done or not follow:
                        break
                    else:
                        store.cond.wait(0.1)
                        continue
                self.write_chunk((line + '\n').encode())
        except (BrokenPipeError, ConnectionResetError):
            return
        self.end_stream()

    def watch(self, kind):
        store = self.store
        query = parse_qs(urlparse(self.path).query)
        try:
            timeout = int((query.get('timeoutSeconds') or ['30'])[0])
        except ValueError:
            timeout = 30
        deadline = time.monotonic() + max(1, timeout)
        self.begin_stream()
        seen = {}
        try:
            while time.monotonic() < deadline:
                with store.lock:
                    if kind == 'jobs':
                        objects = {name: job for name, job in
                                   store.jobs.items()}
                    else:
                        objects = {name: pod.body for name, pod in
                                   store.pods.items()}
                current = {name: json.dumps(body, sort_keys=True)
                           for name, body in objects.items()}
                for name, body in objects.items():
                    payload = current[name]
                    event = ('ADDED' if name not in seen
                             else 'MODIFIED'
                             if seen[name] != payload else None)
                    if event is None:
                        continue
                    seen[name] = payload
                    line = json.dumps({'type': event, 'object': body})
                    self.write_chunk((line + '\n').encode())
                for name in list(seen):
                    if name not in objects:
                        del seen[name]
                        line = json.dumps({'type': 'DELETED', 'object': {
                            'kind': 'Status', 'metadata': {'name': name}}})
                        self.write_chunk((line + '\n').encode())
                time.sleep(0.2)
        except (BrokenPipeError, ConnectionResetError):
            return
        self.end_stream()


class GithubHandler(QuietHandler):
    PULL_PATH = re.compile(r'^/repos/([^/]+)/([^/]+)/pulls/(\d+)$')
    CHECKS_PATH = re.compile(
        r'^/repos/([^/]+)/([^/]+)/commits/([0-9a-fA-F]+)/check-runs$')

    def do_GET(self):
        self.dispatch('GET')

    def do_POST(self):
        self.dispatch('POST')

    def authorized(self):
        scheme, _, token = (self.headers.get('Authorization') or '').partition(
            ' ')
        return scheme.lower() == 'bearer' and bool(token.strip())

    def dispatch(self, method):
        path = urlparse(self.path).path
        self.server.record(f'{method} {path}')
        if method == 'GET' and path == '/user':
            return self.send_json(200, {'login': 'local-check'})
        pull = self.PULL_PATH.match(path) if method == 'GET' else None
        checks = self.CHECKS_PATH.match(path) if method == 'GET' else None
        if pull is None and checks is None:
            return self.send_json(404, {'message': 'Not Found'})
        if not self.authorized():
            return self.send_json(401, {'message': 'Requires authentication'})
        if pull is not None:
            owner, name, number = pull.group(1), pull.group(2), int(
                pull.group(3))
            return self.send_json(200, {
                'number': number,
                'state': 'open',
                'merged': False,
                'head': {'sha': pull_head_sha(owner, name, number)},
                'html_url': f'https://github.com/{owner}/{name}/pull/{number}',
                'title': f'Fake PR {number}',
            })
        return self.send_json(200, check_runs_body(self.server.checks))


class KubeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class GithubServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, log_path, checks='failing'):
        super().__init__(address, handler)
        self.log_path = log_path
        self.checks = checks
        self.log_lock = threading.Lock()

    def record(self, line):
        with self.log_lock:
            with open(self.log_path, 'a', encoding='utf-8') as handle:
                handle.write(line + '\n')


KUBECONFIG = """apiVersion: v1
kind: Config
clusters:
- name: fake
  cluster:
    server: {server}
    insecure-skip-tls-verify: true
users:
- name: fake
  user:
    token: dummy-local-token
contexts:
- name: fake
  context:
    cluster: fake
    user: fake
    namespace: {namespace}
current-context: fake
"""


def main():
    parser = argparse.ArgumentParser(
        description='Fake Kubernetes and GitHub APIs for a local cloud agent.')
    parser.add_argument('--dir', required=True,
                        help='directory for kubeconfig, env, and records')
    parser.add_argument('--kube-port', type=int, default=0,
                        help='Kubernetes API port (0 picks a free one)')
    parser.add_argument('--github-port', type=int, default=0,
                        help='GitHub API port (0 picks a free one)')
    parser.add_argument('--pr-number', type=int, default=4242,
                        help='pull request number reported by the run')
    parser.add_argument('--run-seconds', type=float, default=3,
                        help='how long the fake runner pod takes to finish')
    parser.add_argument('--checks', choices=CHECK_MODES, default='failing',
                        help='check-run scenario served for a PR head sha: '
                             'failing (default), passing, pending, or none')
    args = parser.parse_args()

    root = os.path.abspath(os.path.expanduser(args.dir))
    os.makedirs(os.path.join(root, 'jobs'), exist_ok=True)
    os.makedirs(os.path.join(root, 'secrets'), exist_ok=True)
    github_log = os.path.join(root, 'github-requests.log')
    open(github_log, 'w', encoding='utf-8').close()

    store = Store(root, args.run_seconds, args.pr_number)
    kube = KubeServer(('127.0.0.1', args.kube_port), KubeHandler)
    kube.store = store
    github = GithubServer(('127.0.0.1', args.github_port), GithubHandler,
                          github_log, args.checks)
    kube_url = f'http://127.0.0.1:{kube.server_address[1]}'
    github_url = f'http://127.0.0.1:{github.server_address[1]}'

    with open(os.path.join(root, 'kubeconfig'), 'w', encoding='utf-8') as out:
        out.write(KUBECONFIG.format(server=kube_url, namespace=NAMESPACE))
    with open(os.path.join(root, 'env'), 'w', encoding='utf-8') as out:
        out.write(f'KUBE_URL={kube_url}\nGITHUB_API_URL={github_url}\n')

    stop = threading.Event()
    notified = {'count': 0}

    def on_signal(_signum, _frame):
        notified['count'] += 1
        stop.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    threads = [
        threading.Thread(target=kube.serve_forever, kwargs={
            'poll_interval': 0.1}, daemon=True),
        threading.Thread(target=github.serve_forever, kwargs={
            'poll_interval': 0.1}, daemon=True),
    ]
    for thread in threads:
        thread.start()

    print(f'ready kube={kube_url} github={github_url}', flush=True)
    try:
        while not stop.wait(0.2):
            pass
    finally:
        kube.shutdown()
        github.shutdown()
        kube.server_close()
        github.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
