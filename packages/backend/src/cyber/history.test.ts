import { ConfigReader } from '@backstage/config';
import JSZip from 'jszip';
import { overview } from './github';
import { projectReport } from './report';

jest.mock('universal-github-app-jwt', () => ({
  githubAppJwt: async () => ({ token: 'app' }),
}));

const repository = 'alaborderie/example';
const commit = 'a'.repeat(40);
const finding = {
  id: 'opaque',
  ruleId: 'private',
  title: 'private',
  severity: 'high',
  path: 'masked/0123456789abcdef',
  line: 42,
};
const sample = {
  schemaVersion: 1,
  scanner: 'checkmarx',
  repository,
  commit,
  scannedAt: '2026-01-02T00:00:00Z',
  status: 'success',
  findings: [finding],
};

afterEach(() => jest.restoreAllMocks());

it('never builds source paths from historical Betterleaks aliases', () => {
  const report = projectReport(
    { ...sample, scanner: 'betterleaks' },
    'betterleaks',
  );
  expect(report.findings?.[0]?.path).toBeUndefined();
});

it.each([
  { scenario: 'import', id: 2, status: 'success' },
  { scenario: 'rerun', id: 2, status: 'success' },
  { scenario: 'failure', id: 3, status: 'error' },
  { scenario: 'expired', id: 3, status: 'expired' },
])(
  'selects the latest usable report without overriding failures ($scenario)',
  async ({ scenario, id: expectedId, status }) => {
    const config = new ConfigReader({
      integrations: {
        github: [
          {
            host: 'github.com',
            apps: [{ appId: 1, privateKey: 'unused' }],
          },
        ],
      },
    });
    const runs = [3, 2, 1].map(id => ({
      id,
      head_branch: 'main',
      head_repository: { full_name: 'alaborderie/cyber-lab' },
      event: 'workflow_dispatch',
      created_at: '2026-01-03T00:00:00Z',
      conclusion: scenario === 'failure' && id === 3 ? 'failure' : 'success',
      status: 'completed',
    }));
    const files = (scenario === 'rerun' ? [30, 20, 21, 10] : [30, 21, 10]).map(
      id => ({
        id,
        name: 'cyber-lab-checkmarx',
        expired: scenario === 'expired' && id === 30,
        size_in_bytes: 512,
        workflow_run: { id: Math.floor(id / 10) },
      }),
    );
    const downloaded: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/installation')) return Response.json({ id: 42 });
      if (path.endsWith('/access_tokens'))
        return Response.json({ token: 'test' });
      if (path.endsWith('/workflows'))
        return Response.json({
          workflows: [{ id: 1, path: '.github/workflows/checkmarx.yml' }],
        });
      if (path.endsWith('/runs')) return Response.json({ workflow_runs: runs });
      if (path.endsWith('/artifacts'))
        return Response.json({ artifacts: files });
      if (path.endsWith('/zip'))
        return Response.redirect(
          `https://example.blob.core.windows.net/${path.split('/').at(-2)}`,
          302,
        );
      downloaded.push(path);
      const report =
        path === '/21'
          ? sample
          : { ...sample, scannedAt: '2026-01-01T00:00:00Z', findings: [] };
      const bytes = await new JSZip()
        .file('report.json', JSON.stringify(report))
        .generateAsync({ type: 'uint8array' });
      return new Response(new Uint8Array(bytes));
    });
    const history = (await overview(config))[1]!.runs;
    expect(downloaded).toContain('/21');
    expect(downloaded).not.toContain('/20');
    const latest = history[0];
    expect(latest).toMatchObject({ id: expectedId, status });
    const details =
      latest && 'findings' in latest ? latest.findings : undefined;
    const high = expect.objectContaining({ severity: 'high' });
    expect(details).toEqual(status === 'success' ? [high] : undefined);
    expect(history.find(run => run.id === 1)).not.toHaveProperty('findings');
  },
);
