import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import JSZip from 'jszip';
import request from 'supertest';
import { overview } from './github';
import cyber from './index';
import { projectPortfolio, projectReport, unpack } from './report';

jest.mock('universal-github-app-jwt', () => ({
  githubAppJwt: async () => ({ token: 'app' }),
}));

const finding = {
  id: 'private-id',
  ruleId: 'private-rule',
  severity: 'high',
  title: 'private-title',
  url: 'https://example.invalid/private-url',
  path: 'src/index.ts',
  line: 9,
};
const sample = {
  schemaVersion: 1,
  scanner: 'trivy',
  repository: 'alaborderie/example',
  commit: 'a'.repeat(40),
  scannedAt: new Date().toISOString(),
  status: 'success',
  findings: [finding],
};
const archive = (zip: JSZip) =>
  zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
const appConfig = {
  integrations: {
    github: [
      { host: 'github.com', apps: [{ appId: '1', privateKey: 'unused' }] },
    ],
  },
};
const config = new ConfigReader(appConfig);

afterEach(() => jest.restoreAllMocks());

it('enforces user credentials and owner authorization before GitHub access', async () => {
  const { server } = await startTestBackend({ features: [cyber] });
  const get = (auth: string) =>
    request(server).get('/api/cyber/overview').set('Authorization', auth);
  const none = await get(mockCredentials.none.header());
  expect(none.status).toBe(401);
  const other = await get(mockCredentials.user.header('user:default/guest'));
  expect(other.status).toBe(403);
  const service = await get(
    mockCredentials.service.header({
      onBehalfOf: mockCredentials.service('test'),
      targetPluginId: 'cyber',
    }),
  );
  expect(service.status).toBe(403);
  const owner = await get(
    mockCredentials.user.header('user:default/alaborderie'),
  );
  expect(owner.status).toBe(503);
  expect(owner.body).toEqual({ error: 'Cyber reports unavailable' });
  expect(owner.headers['cache-control']).toContain('no-store');
});

it('serves the owner a cached empty overview without sharing it with guests', async () => {
  const { server } = await startTestBackend({
    features: [cyber, mockServices.rootConfig.factory({ data: appConfig })],
  });
  const call = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 42 }))
    .mockResolvedValueOnce(Response.json({ token: 'installation' }))
    .mockResolvedValueOnce(Response.json({ workflows: [] }));
  const get = (user: string, version = '?v=2') =>
    request(server)
      .get(`/api/cyber/overview${version}`)
      .set(
        'Authorization',
        mockCredentials.user.header(`user:default/${user}`),
      );
  const result = await get('alaborderie');
  expect(result.status).toBe(200);
  expect(result.body).toEqual(
    ['trivy', 'opengrep', 'betterleaks'].map(scanner => ({
      scanner,
      runs: [],
    })),
  );
  expect((await get('guest')).status).toBe(403);
  expect((await get('alaborderie')).status).toBe(200);
  expect((await get('alaborderie', '')).body).toEqual([
    { scanner: 'trivy', runs: [] },
    { scanner: 'betterleaks', runs: [] },
  ]);
  expect(call).toHaveBeenCalledTimes(3);
});

it('limits the installation grant, trusts matching main runs only and strips private fields', async () => {
  const bytes = await archive(
    new JSZip().file('report.json', JSON.stringify(sample)),
  );
  const run = {
    id: 3,
    head_branch: 'main',
    head_repository: { full_name: 'alaborderie/cyber-lab' },
    event: 'schedule',
    created_at: sample.scannedAt,
    conclusion: 'success',
    status: 'completed',
  };
  const file = {
    id: 7,
    name: 'cyber-lab-trivy',
    size_in_bytes: bytes.length,
    expired: false,
    workflow_run: { id: 3 },
  };
  let grant;
  let sentCredentials = true;
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url, options) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/installation')) return Response.json({ id: 42 });
      if (path === '/app/installations/42/access_tokens') {
        grant = JSON.parse(String(options?.body));
        return Response.json({ token: 'installation' });
      }
      if (path.endsWith('/workflows'))
        return Response.json({
          workflows: [
            { id: 1, path: '.github/workflows/trivy.yml' },
            { id: 2, path: '.github/workflows/opengrep.yml' },
          ],
        });
      if (path.endsWith('/1/runs'))
        return Response.json({
          workflow_runs: [
            { ...run, id: 10, event: 'pull_request' },
            { ...run, id: 9, head_branch: 'feature' },
            run,
            { ...run, id: 2 },
            { ...run, id: 1 },
            { ...run, id: 4, status: 'in_progress' },
            { ...run, id: 5, conclusion: 'failure' },
            { ...run, id: 6 },
          ],
        });
      if (path.endsWith('/artifacts'))
        return Response.json({
          artifacts: [
            file,
            { ...file, workflow_run: { id: 2 }, expired: true },
            { ...file, workflow_run: { id: 1 }, name: 'unexpected' },
            { ...file, workflow_run: { id: 6 }, id: 8 },
          ],
        });
      if (path.endsWith('/7/zip'))
        return Response.redirect(
          'https://example.blob.core.windows.net/report',
          302,
        );
      if (path.endsWith('/8/zip'))
        return Response.redirect('https://example.invalid/not-allowed', 302);
      if (path === '/report') {
        sentCredentials = !!options?.headers;
        return new Response(new Uint8Array(bytes));
      }
      return new Response(null, { status: 403 });
    });
  const result = await overview(config);
  expect(grant).toEqual({
    repositories: ['cyber-lab'],
    permissions: { actions: 'read' },
  });
  expect(sentCredentials).toBe(false);
  expect(
    fetchMock.mock.calls.some(([url]) =>
      String(url).includes('example.invalid'),
    ),
  ).toBe(false);
  expect(result[0]?.runs.map(r => r.status)).toEqual([
    'success',
    'expired',
    'missing',
    'running',
    'error',
    'error',
  ]);
  expect(result[0]?.runs[0]).toMatchObject({
    counts: { high: 1 },
    findings: [{ path: 'src/index.ts', line: 9 }],
  });
  expect(JSON.stringify(result).includes('private-')).toBe(false);
  expect(result[1]?.unavailable).toBe(true);
  expect(result[2]).toEqual({ scanner: 'betterleaks', runs: [] });
});

it('rejects invalid archives, extra entries and oversized inflation', async () => {
  await expect(unpack(Buffer.alloc(2))).rejects.toThrow();
  for (const zip of [
    new JSZip().file('other', '{}'),
    new JSZip().file('report.json', '{}').file('extra', ''),
    new JSZip().file('report.json', ' '.repeat(4194305)),
  ]) {
    await expect(unpack(await archive(zip))).rejects.toThrow();
  }
});

it('rejects foreign, malformed and mismatched reports', () => {
  for (const change of [
    { repository: 'other/example' },
    { scanner: 'opengrep' },
    { extra: 'field' },
    { scannedAt: 'invalid' },
    { commit: 'main' },
    { schemaVersion: 2 },
    { findings: [{ ...finding, path: '../outside' }] },
    { findings: [{ ...finding, line: 0 }] },
    { findings: [{ ...finding, extra: true }] },
  ]) {
    expect(() => projectReport({ ...sample, ...change }, 'trivy')).toThrow();
  }
});

it('separates failed scans, zero results and capped high-priority details', () => {
  expect(
    projectReport({ ...sample, status: 'error' }, 'trivy'),
  ).not.toHaveProperty('counts');
  expect(projectReport({ ...sample, findings: [] }, 'trivy').counts?.high).toBe(
    0,
  );
  const result = projectReport(
    {
      ...sample,
      findings: [
        ...Array(120).fill(finding),
        {
          ...finding,
          severity: 'critical',
          path: 'unsafe?query',
          ruleId: 'CVE-2025-1234',
        },
      ],
    },
    'trivy',
  );
  expect(result.counts).toMatchObject({ critical: 1, high: 120 });
  expect(result.findings).toHaveLength(100);
  expect(result.findings?.[0]?.rule).toBe('CVE-2025-1234');
  expect(result.findings?.[0]?.path).toBeUndefined();
});

it('projects only bounded owner totals and preserves unknown scan status', () => {
  const values = [sample.scannedAt, [1, 2, 3, 4, 5]];
  const row = {
    repository: sample.repository,
    commit: sample.commit,
    opengrep: values,
    trivy: values,
    betterleaks: [sample.scannedAt, null],
  };
  const batch = projectPortfolio([row], 415);
  expect(batch('opengrep')[0]).toMatchObject({
    status: 'success',
    counts: { critical: 1, unknown: 5 },
  });
  expect(batch('betterleaks')[0]).toMatchObject({ status: 'error' });
  expect(batch('betterleaks')[0]).not.toHaveProperty('counts');
  for (const rows of [
    [row, row],
    [{ ...row, raw: 'private' }],
    [{ ...row, repository: 'org/repo' }],
    [{ ...row, trivy: [sample.scannedAt, [-1, 0, 0, 0, 0]] }],
  ]) {
    expect(() => projectPortfolio(rows, 415)).toThrow();
  }
});

it.each(['success', 'failure', 'expired', 'missing', 'push'])(
  'loads only a successful personal dispatch (%s)',
  async scenario => {
    const value = [sample.scannedAt, [1, 2, 3, 4, 5]];
    const bytes = await archive(
      new JSZip().file(
        'report.json',
        JSON.stringify([
          {
            repository: sample.repository,
            commit: sample.commit,
            trivy: value,
            opengrep: value,
            betterleaks: value,
          },
        ]),
      ),
    );
    const run = {
      id: 42,
      event: scenario === 'push' ? 'push' : 'workflow_dispatch',
      head_branch: 'main',
      head_repository: { full_name: 'alaborderie/cyber-lab' },
      created_at: sample.scannedAt,
      status: 'completed',
      conclusion: scenario === 'failure' ? 'failure' : 'success',
    };
    const file = {
      id: 8,
      name: 'cyber-lab-portfolio',
      expired: scenario === 'expired',
      size_in_bytes: bytes.length,
      workflow_run: { id: 42 },
    };
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 42 }))
      .mockResolvedValueOnce(Response.json({ token: 'test' }))
      .mockResolvedValueOnce(
        Response.json({
          workflows: [{ id: 7, path: '.github/workflows/portfolio.yml' }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ workflow_runs: [run] }))
      .mockResolvedValueOnce(
        Response.json({ artifacts: scenario === 'missing' ? [] : [file] }),
      )
      .mockResolvedValueOnce(
        Response.redirect('https://example.blob.core.windows.net/report', 302),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
    const rows = await overview(config);
    const success = scenario === 'success';
    const expected = expect.objectContaining({
      id: 42,
      status: 'success',
      repository: sample.repository,
    });
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.portfolio).toEqual(success ? [expected] : null);
      expect(row.runs).toEqual([]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(success ? 7 : 5);
  },
);

it('accepts a fixed portfolio request only from the owner', async () => {
  const { server } = await startTestBackend({
    features: [cyber, mockServices.rootConfig.factory({ data: appConfig })],
  });
  const call = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 42 }))
    .mockResolvedValueOnce(Response.json({ token: 'dispatch' }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const post = (who: string) =>
    request(server)
      .post('/api/cyber/scan')
      .set('Authorization', mockCredentials.user.header(`user:default/${who}`))
      .send({ repository: 'other/target' });
  expect((await post('guest')).status).toBe(403);
  expect(call).not.toHaveBeenCalled();
  expect((await post('alaborderie')).status).toBe(202);
  expect(JSON.parse(String(call.mock.calls[1]![1]?.body))).toEqual({
    repositories: ['cyber-lab'],
    permissions: { contents: 'write' },
  });
  expect(call.mock.calls[2]![0]).toBe(
    'https://api.github.com/repos/alaborderie/cyber-lab/dispatches',
  );
  expect(JSON.parse(String(call.mock.calls[2]![1]?.body))).toEqual({
    event_type: 'cyber-weekly',
  });
  call.mockRejectedValueOnce(new Error('private'));
  const failed = await post('alaborderie');
  expect(failed.status).toBe(503);
  expect(failed.text).not.toContain('private');
});

it('schedules the same request once across production instances', async () => {
  const scheduleTask = jest.fn().mockResolvedValue(undefined);
  await startTestBackend({
    features: [
      cyber,
      mockServices.scheduler.mock({ scheduleTask }).factory,
      mockServices.rootConfig.factory({
        data: { ...appConfig, cyber: { weeklyScan: true } },
      }),
    ],
  });
  expect(scheduleTask).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'personal-repository-scan',
      scope: 'global',
      frequency: { cron: '0 6 * * 1' },
    }),
  );
  const call = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 42 }))
    .mockResolvedValueOnce(Response.json({ token: 'dispatch' }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await scheduleTask.mock.calls[0][0].fn();
  expect(call.mock.calls[2]![0]).toBe(
    'https://api.github.com/repos/alaborderie/cyber-lab/dispatches',
  );
});
