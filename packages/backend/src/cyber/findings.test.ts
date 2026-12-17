import {
  mockCredentials,
  startTestBackend,
} from '@backstage/backend-test-utils';
import request from 'supertest';
import cyber from './index';
import { defaultBranch, downloadFindings, overview } from './github';
import { projectPortfolio, projectReport } from './report';
import { portfolioAlerts } from './findings';

jest.mock('./github', () => ({
  overview: jest.fn(),
  defaultBranch: jest.fn(),
  downloadFindings: jest.fn(),
}));
const repository = 'alaborderie/demo';
const commit = 'a'.repeat(40);
const scannedAt = new Date().toISOString();
const values = [scannedAt, [0, 0, 0, 0, 2]];
const empty = [scannedAt, [0, 0, 0, 0, 0]];
const batch = projectPortfolio(
  [{ repository, commit, trivy: empty, opengrep: empty, betterleaks: values }],
  42,
);
const history = [
  'f'.repeat(16),
  'unknown',
  'generic-api-key',
  'masked/1234567890abcdef',
  17,
  'c'.repeat(40),
];
const rows = [
  ['trivy', []],
  ['opengrep', []],
  ['betterleaks', [history, history]],
].map(([scanner, items]) => [repository, scanner, commit, scannedAt, items]);
const data = (['trivy', 'betterleaks', 'opengrep'] as const).map(scanner => ({
  scanner,
  portfolio: batch(scanner),
  runs: [],
}));
const owner = mockCredentials.user.header('user:default/alaborderie');
const guest = mockCredentials.user.header('user:default/guest');
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('binds details to scan identity and every severity count, masking Betterleaks again', () => {
  for (const raw of [
    [],
    [...rows, rows[0]],
    rows.slice(0, 2),
    [
      ...rows.slice(0, 2),
      [repository, 'betterleaks', commit, scannedAt, [history]],
    ],
    rows.map(r => [...r.slice(0, 2), 'b'.repeat(40), ...r.slice(3)]),
  ]) {
    expect(() => portfolioAlerts(data, raw)).toThrow();
  }
  const dirty = JSON.parse(JSON.stringify(rows));
  dirty[2][4][0][3] = 'private-filename';
  dirty[2][4][0][2] = 'ghp_sensitive';
  const alerts = portfolioAlerts(data, dirty);
  expect(JSON.stringify(alerts)).not.toMatch(/sensitive|private-filename/);
  expect(alerts[1]).toMatchObject({
    alias: history[3],
    line: 17,
    revision: history[5],
  });
});

it('shares owner-only pagination and an explicit, server-resolved fix across action clients', async () => {
  const { server } = await startTestBackend({ features: [cyber] });
  jest.mocked(overview).mockResolvedValue(data);
  jest.mocked(downloadFindings).mockResolvedValue(rows);
  jest.mocked(defaultBranch).mockResolvedValue('develop');
  const invoke = (action: string, input: object, auth = owner) =>
    request(server)
      .post(`/api/cyber/.backstage/actions/v1/actions/cyber:${action}/invoke`)
      .set('Authorization', auth)
      .send(input);
  const list = 'get-findings';
  const fix = 'fix-with-agent';
  const fake = { scope: 'portfolio', confirm: true, key: 'a'.repeat(64) };
  await invoke(list, {}, guest).expect(403);
  await invoke(fix, fake, guest).expect(403);
  expect(overview).not.toHaveBeenCalled();
  const first = (await invoke(list, { limit: 1 }).expect(200)).body.output;
  expect(first).toMatchObject({
    total: 2,
    scope: 'portfolio',
    findings: [{ repository, scanner: 'betterleaks', alias: history[3] }],
  });
  const next = (
    await invoke(list, { scanner: 'betterleaks', offset: 1 }).expect(200)
  ).body.output;
  expect(next.findings[0].key).not.toBe(first.findings[0].key);
  expect((await invoke(list, { severity: 'high' })).body.output.total).toBe(0);
  expect(downloadFindings).toHaveBeenCalledTimes(1);
  const input = { ...fake, key: first.findings[0].key };
  await invoke(fix, fake).expect(400);
  await invoke(fix, { ...input, confirm: false }).expect(400);
  await invoke(fix, {
    ...input,
    repo: 'other/repo',
    prompt: 'override',
  }).expect(400);
  expect(defaultBranch).not.toHaveBeenCalled();
  const launch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json(
        { id: 'ag_abcdef', status: 'queued', prompt: 'private' },
        { status: 201 },
      ),
    );
  const result = await invoke(fix, input).expect(200);
  expect(result.body.output).toEqual({
    id: 'ag_abcdef',
    status: 'queued',
    url: '/cloud-agents/agents/ag_abcdef',
  });
  await invoke(fix, input).expect(200);
  expect(launch).toHaveBeenCalledTimes(1);
  const [url, opts] = launch.mock.calls[0]!;
  expect(String(url)).toMatch(/cloud-agents\/agents$/);
  expect(opts?.headers).toMatchObject({
    Authorization: expect.stringMatching(/^Bearer /),
  });
  const body = JSON.parse(String(opts?.body));
  expect(body).toMatchObject({
    repo: repository,
    base: 'develop',
    tier: 'flash',
  });
  expect(body.prompt).toContain(history[3]);
  expect(body.prompt).toContain('Never merge');
});

it('lists current individual findings only and refuses keys from stale or obscured runs', async () => {
  const { server } = await startTestBackend({ features: [cyber] });
  const sample = projectReport(
    {
      schemaVersion: 1,
      scanner: 'opengrep',
      repository,
      commit,
      scannedAt,
      status: 'success',
      findings: [
        {
          id: 'raw-id',
          severity: 'high',
          title: 'private',
          ruleId: 'security.rule',
          path: 'src/main.ts',
          line: 9,
        },
      ],
    },
    'opengrep',
  );
  const run = { ...sample, id: 22 };
  const runs = [run];
  jest
    .mocked(overview)
    .mockResolvedValue([{ scanner: 'opengrep', runs, portfolio: undefined }]);
  const invoke = (name: string, body: object) =>
    request(server)
      .post(`/api/cyber/.backstage/actions/v1/actions/cyber:${name}/invoke`)
      .set('Authorization', owner)
      .send({ scope: 'individual', ...body });
  const page = (await invoke('get-findings', {}).expect(200)).body.output;
  expect(page.findings).toMatchObject([
    { rule: 'security.rule', path: 'src/main.ts' },
  ]);
  const key = page.findings[0].key;
  run.scannedAt = '2020-01-01T00:00:00Z';
  await invoke('fix-with-agent', { key, confirm: true }).expect(400);
  expect((await invoke('get-findings', {})).body.output.total).toBe(0);
  run.scannedAt = scannedAt;
  runs.unshift({ repository, scannedAt, id: 23, status: 'error' });
  expect((await invoke('get-findings', {})).body.output.total).toBe(0);
  expect(defaultBranch).not.toHaveBeenCalled();
});
