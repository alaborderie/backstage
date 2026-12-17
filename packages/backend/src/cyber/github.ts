import type { Config } from '@backstage/config';
import { githubAppJwt } from 'universal-github-app-jwt';
import { z } from 'zod';
import {
  projectPortfolio,
  projectReport,
  scanners,
  type Scanner,
  unpack,
} from './report';

const api = 'https://api.github.com';
const repo = '/repos/alaborderie/cyber-lab';
const id = z.int().positive();
const workflow = z.object({ id, path: z.string() });
const run = z.object({
  id,
  created_at: z.iso.datetime(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  head_branch: z.string().nullable(),
  head_repository: z.object({ full_name: z.string() }).nullable(),
});
const artifact = z.object({
  id,
  name: z.string(),
  expired: z.boolean(),
  size_in_bytes: z.int().nonnegative(),
  workflow_run: z.object({ id }).nullable(),
});
const maxBytes = 2 * 1024 * 1024;

function request(token: string, path: string, body?: object) {
  return fetch(api + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
}

async function json(
  token: string,
  path: string,
  body?: object,
): Promise<unknown> {
  const response = await request(token, path, body);
  if (!response.ok) throw new Error('GitHub unavailable');
  return response.json();
}

async function installationToken(
  config: Config,
  dispatch = false,
  target?: string,
) {
  const app = config
    .getOptionalConfigArray('integrations.github')
    ?.find(item => item.getString('host') === 'github.com')
    ?.getOptionalConfigArray('apps')?.[0];
  if (!app) throw new Error('Missing GitHub App');
  const jwt = await githubAppJwt({
    id: app.getNumber('appId'),
    privateKey: app.getString('privateKey'),
  });
  const installation = z
    .object({ id })
    .parse(await json(jwt.token, `${repo}/installation`));
  const permissions = dispatch ? { contents: 'write' } : { actions: 'read' };
  const result = await json(
    jwt.token,
    `/app/installations/${installation.id}/access_tokens`,
    {
      repositories: [target?.split('/')[1] ?? 'cyber-lab'],
      permissions: target ? { metadata: 'read' } : permissions,
    },
  );
  return z.object({ token: z.string().min(1) }).parse(result).token;
}

// Repository dispatch needs contents:write. Keep this grant separate from report reads.
export async function requestScan(config: Config) {
  const token = await installationToken(config, true);
  const response = await request(token, `${repo}/dispatches`, {
    event_type: 'cyber-weekly',
  });
  if (response.status !== 204) throw new Error('Scan request rejected');
}

async function download(token: string, artifactId: number, details = false) {
  const redirect = await request(
    token,
    `${repo}/actions/artifacts/${artifactId}/zip`,
  );
  if (redirect.status !== 302) throw new Error('Download unavailable');
  const target = new URL(redirect.headers.get('location') ?? '');
  if (
    target.protocol !== 'https:' ||
    target.port ||
    target.username ||
    target.password ||
    ![
      '.blob.core.windows.net',
      '.actions.githubusercontent.com',
      '.githubusercontent.com',
    ].some(domain => target.hostname.endsWith(domain))
  ) {
    throw new Error('Unexpected artifact host');
  }
  // The signed URL is private and receives no GitHub credentials.
  const response = await fetch(target, {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok || !response.body) throw new Error('Download failed');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > (details ? 8 * 1024 * 1024 : maxBytes))
      throw new Error('Archive too large');
    chunks.push(chunk);
  }
  return unpack(Buffer.concat(chunks), details ? 16 * 1024 * 1024 : undefined);
}

async function scan(
  token: string,
  scanner: Scanner,
  item: z.infer<typeof run>,
  artifacts: z.infer<typeof artifact>[],
) {
  const base = { id: item.id, scannedAt: item.created_at };
  if (item.status !== 'completed') return { ...base, status: 'running' };
  const matches = artifacts.filter(
    a => a.workflow_run?.id === item.id && a.name === `cyber-lab-${scanner}`,
  );
  // Re-runs share the run ID. Like @actions/artifact, use the highest ID
  // and never fall back to a previous attempt if that archive is unusable.
  const file = matches.sort((a, b) => b.id - a.id)[0];
  const failed = item.conclusion !== 'success';
  if (!file) return { ...base, status: failed ? 'error' : 'missing' };
  if (file.expired) return { ...base, status: failed ? 'error' : 'expired' };
  if (file.size_in_bytes > maxBytes) return { ...base, status: 'error' };
  try {
    const result = projectReport(await download(token, file.id), scanner);
    if (failed)
      return {
        id: item.id,
        repository: result.repository,
        scannedAt: result.scannedAt,
        status: 'error',
      };
    return { ...base, ...result };
  } catch {
    // Parsing/HTTP errors can contain private payloads or signed URLs.
    return { ...base, status: 'error' };
  }
}

async function sources(
  token: string,
  scanner: Scanner | 'portfolio',
  workflowId: number,
) {
  const name = `cyber-lab-${scanner}`;
  const [runs, files] = await Promise.all([
    json(
      token,
      `${repo}/actions/workflows/${workflowId}/runs?branch=main&per_page=30`,
    ),
    json(token, `${repo}/actions/artifacts?name=${name}&per_page=100`),
  ]);
  const trusted = z
    .object({ workflow_runs: z.array(run) })
    .parse(runs)
    .workflow_runs.filter(
      item =>
        item.head_branch === 'main' &&
        item.head_repository?.full_name === 'alaborderie/cyber-lab' &&
        [
          'push',
          'schedule',
          'workflow_dispatch',
          'repository_dispatch',
        ].includes(item.event),
    )
    .slice(0, 8);
  const filesByRun = z
    .object({ artifacts: z.array(artifact) })
    .parse(files).artifacts;
  return { trusted, filesByRun };
}

async function coverage(token: string, workflowId: number) {
  const { trusted, filesByRun } = await sources(token, 'portfolio', workflowId);
  const latest = trusted[0];
  if (!latest) return undefined;
  const file = filesByRun
    .filter(
      f => f.workflow_run?.id === latest.id && f.name === 'cyber-lab-portfolio',
    )
    .sort((a, b) => b.id - a.id)[0];
  if (
    latest.event !== 'workflow_dispatch' ||
    latest.status !== 'completed' ||
    latest.conclusion !== 'success' ||
    !file ||
    file.expired ||
    file.size_in_bytes > maxBytes
  )
    throw new Error('Personal scan summary unavailable');
  return projectPortfolio(await download(token, file.id), latest.id);
}

type Run = {
  id: number;
  repository?: string;
  scannedAt: string;
  status: string;
  commit?: string;
  findings?: ReturnType<typeof projectReport>['findings'];
};

async function history(
  token: string,
  scanner: Scanner,
  workflowId: number,
): Promise<Run[]> {
  const { trusted, filesByRun } = await sources(token, scanner, workflowId);
  const results: Awaited<ReturnType<typeof scan>>[] = [];
  const first = new Map<string, number>();
  for (const item of trusted) {
    const result = await scan(token, scanner, item, filesByRun);
    const { repository } = result;
    if (!repository) {
      // An unknown target blocks comparisons across this run for every repo.
      first.clear();
    } else if (result.status !== 'success') {
      first.delete(repository);
    } else {
      // A later import may describe an older scan. Keep the
      // newest scan first within each uninterrupted group of successes.
      const index = first.get(repository);
      if (index === undefined) {
        first.set(repository, results.length);
      } else {
        const previous = results[index]!;
        if (Date.parse(result.scannedAt) > Date.parse(previous.scannedAt)) {
          results[index] = result;
          results.push(previous);
          continue;
        }
      }
    }
    results.push(result);
  }
  const seen = new Set<string>();
  return results.map(result => {
    if (!result.repository) return result;
    if (seen.has(result.repository) && 'findings' in result) {
      const { findings: _details, ...summary } = result;
      return summary;
    }
    seen.add(result.repository);
    return result;
  });
}

export async function overview(config: Config) {
  const token = await installationToken(config);
  const { workflows } = z
    .object({ workflows: z.array(workflow) })
    .parse(await json(token, `${repo}/actions/workflows?per_page=100`));
  const batch = workflows.find(
    w => w.path === '.github/workflows/portfolio.yml',
  );
  const snapshot = batch
    ? await coverage(token, batch.id).catch(() => null)
    : undefined;
  return Promise.all(
    scanners.map(async scanner => {
      const match = workflows.find(
        w => w.path === `.github/workflows/${scanner}.yml`,
      );
      const portfolio = snapshot === null ? null : snapshot?.(scanner);
      try {
        return {
          scanner,
          portfolio,
          runs: match ? await history(token, scanner, match.id) : [],
        };
      } catch {
        return { scanner, portfolio, runs: [], unavailable: true };
      }
    }),
  );
}

export async function downloadFindings(config: Config, runId: number) {
  const token = await installationToken(config);
  const files = z
    .object({ artifacts: z.array(artifact) })
    .parse(
      await json(token, `${repo}/actions/runs/${runId}/artifacts?per_page=100`),
    );
  const file = files.artifacts
    .filter(
      f => f.workflow_run?.id === runId && f.name === 'cyber-lab-findings',
    )
    .sort((a, b) => b.id - a.id)[0];
  if (!file || file.expired || file.size_in_bytes > 8 * 1024 * 1024)
    throw new Error('Findings unavailable');
  return download(token, file.id, true);
}

export async function defaultBranch(config: Config, repository: string) {
  const token = await installationToken(config, false, repository);
  const data = z
    .object({
      full_name: z.literal(repository),
      archived: z.literal(false),
      disabled: z.literal(false),
      default_branch: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/),
    })
    .parse(await json(token, `/repos/${repository}`));
  return data.default_branch;
}
