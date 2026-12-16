import {
  mockCredentials,
  startTestBackend,
} from '@backstage/backend-test-utils';
import request from 'supertest';
import cyber from './index';
import { overview } from './github';

jest.mock('./github', () => ({ overview: jest.fn() }));

it('exposes the cached owner projection through the actions registry with bounded filters', async () => {
  const { server } = await startTestBackend({ features: [cyber] });
  const data = [
    {
      scanner: 'trivy',
      portfolio: ['one', 'two'].map(name => ({
        repository: `alaborderie/${name}`,
        id: 5,
        scannedAt: '2026-01-01T00:00:00Z',
        commit: 'a'.repeat(40),
        status: 'success',
        counts: { critical: 1 },
      })),
      runs: [],
    },
    {
      scanner: 'opengrep',
      portfolio: null,
      runs: [{ id: 7, status: 'error', scannedAt: '2026-01-01T00:00:00Z' }],
    },
    {
      scanner: 'betterleaks',
      portfolio: undefined,
      runs: [],
      unavailable: true,
    },
  ] as Awaited<ReturnType<typeof overview>>;
  jest.mocked(overview).mockResolvedValue(data);
  const owner = mockCredentials.user.header('user:default/alaborderie');
  const invoke = (auth: string, input: object = {}) =>
    request(server)
      .post(
        '/api/cyber/.backstage/actions/v1/actions/cyber:get-overview/invoke',
      )
      .set('Authorization', auth)
      .send(input);
  expect((await invoke(mockCredentials.none.header())).status).toBe(401);
  expect(
    (await invoke(mockCredentials.user.header('user:default/guest'))).status,
  ).toBe(403);
  expect(
    (
      await invoke(
        mockCredentials.service.header({
          onBehalfOf: mockCredentials.service('test'),
          targetPluginId: 'cyber',
        }),
      )
    ).status,
  ).toBe(403);
  expect(overview).not.toHaveBeenCalled();
  await request(server)
    .get('/api/cyber/overview?v=2')
    .set('Authorization', owner)
    .expect(200);
  const page = await invoke(owner, { scanner: 'trivy', limit: 1, offset: 1 });
  expect(page.status).toBe(200);
  expect(page.body).toMatchObject({
    output: {
      scanners: [
        {
          scanner: 'trivy',
          total: 2,
          rows: [{ repository: 'alaborderie/two', stale: true }],
        },
      ],
    },
  });
  const selected = await invoke(owner, { repository: 'alaborderie/one' });
  expect(selected.body.output.scanners).toMatchObject([
    { total: 1, rows: [{ repository: 'alaborderie/one' }] },
    { unavailable: true, rows: [] },
    { unavailable: true, rows: [] },
  ]);
  const individual = await invoke(owner, {
    scope: 'individual',
    repository: 'alaborderie/one',
    scanner: 'opengrep',
  });
  expect(individual.body.output.scanners[0].rows).toMatchObject([
    { id: 7, status: 'error' },
  ]);
  expect(overview).toHaveBeenCalledTimes(1);
});

it('sanitizes an unavailable upstream and retries on the next call', async () => {
  const { server } = await startTestBackend({ features: [cyber] });
  jest
    .mocked(overview)
    .mockRejectedValueOnce(new Error('private upstream details'))
    .mockResolvedValueOnce([]);
  const invoke = () =>
    request(server)
      .post(
        '/api/cyber/.backstage/actions/v1/actions/cyber:get-overview/invoke',
      )
      .set(
        'Authorization',
        mockCredentials.user.header('user:default/alaborderie'),
      )
      .send({});
  const failure = await invoke();
  expect(failure.status).toBe(503);
  expect(failure.text).not.toContain('private upstream details');
  expect((await invoke()).status).toBe(200);
});
