import { fireEvent, render, screen } from '@testing-library/react';
import { Dashboard, ScanControl, type History } from './CyberPage';

const run = {
  id: 1,
  scannedAt: new Date().toISOString(),
  repository: 'alaborderie/example',
  commit: 'a'.repeat(40),
  status: 'success' as const,
  counts: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
  findings: [
    { ref: 'item', severity: 'high' as const, path: 'src/main.ts', line: 12 },
  ],
};

const pending = jest.fn(() => new Promise<never>(() => {}));

it('shows only latest findings and filters both summary and history', async () => {
  const data: History[] = [
    { scanner: 'trivy', runs: [run, { ...run, id: 2 }] },
    {
      scanner: 'betterleaks',
      runs: [
        {
          ...run,
          id: 3,
          repository: 'alaborderie/another',
          counts: { ...run.counts, high: 0 },
          findings: [],
        },
      ],
    },
    { scanner: 'opengrep', runs: [] },
  ];
  const invoke = jest.fn().mockResolvedValue({
    total: 1,
    findings: [
      {
        ...run.findings[0],
        key: 'key',
        scanner: 'trivy',
        repository: run.repository,
        commit: run.commit,
      },
    ],
  });
  render(<Dashboard data={data} invoke={invoke} />);
  expect(
    screen.getByText(/1 alert across 2 recent analyses/),
  ).toHaveTextContent('Coverage is incomplete');
  expect(screen.getByText('No data')).toBeInTheDocument();
  expect(
    await screen.findByRole('link', { name: /src\/main.ts/ }),
  ).toHaveAttribute(
    'href',
    `https://github.com/alaborderie/example/blob/${run.commit}/src/main.ts#L12`,
  );
  fireEvent.change(screen.getByLabelText('Repository'), {
    target: { value: 'alaborderie/another' },
  });
  expect(
    screen.getByText(/0 alerts across 1 recent analysis/),
  ).toBeInTheDocument();
  expect(screen.queryByText(/src\/main.ts/)).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Scanner'), {
    target: { value: 'trivy' },
  });
  expect(screen.queryByText('Betterleaks ↗')).not.toBeInTheDocument();
  expect(screen.getByText(/No recent successful analysis/)).toBeInTheDocument();
});

it('never promotes stale, missing or failed results to a current zero', () => {
  render(
    <Dashboard
      invoke={pending}
      data={[
        {
          scanner: 'trivy',
          runs: [{ ...run, scannedAt: '2020-03-01T00:00:00Z' }],
        },
        {
          scanner: 'opengrep',
          runs: [
            { id: 2, status: 'error', scannedAt: run.scannedAt },
            { ...run, id: 3 },
          ],
        },
        {
          scanner: 'betterleaks',
          runs: [{ id: 4, status: 'missing', scannedAt: run.scannedAt }],
        },
      ]}
    />,
  );
  expect(screen.getByText(/No recent successful analysis/)).toBeInTheDocument();
  expect(screen.getAllByText(/Stale/)).toHaveLength(2);
  expect(screen.getAllByText('Analysis error')).toHaveLength(2);
  expect(screen.getAllByText('Report missing')).toHaveLength(2);
  expect(screen.queryByText(/alerts across/)).not.toBeInTheDocument();
});

it('separates personal scan totals from individual runs and supports filtering', () => {
  render(
    <Dashboard
      invoke={pending}
      data={[
        {
          scanner: 'opengrep',
          runs: [run],
          portfolio: [
            { ...run, findings: undefined, counts: { ...run.counts, high: 4 } },
            {
              ...run,
              findings: undefined,
              repository: 'alaborderie/second',
              status: 'error',
              counts: undefined,
            },
          ],
        },
      ]}
    />,
  );
  expect(screen.getByText('Personal repositories')).toBeInTheDocument();
  expect(screen.getByText('1 / 2 recent')).toBeInTheDocument();
  expect(screen.getByText(/4 alerts across/)).toHaveTextContent(
    'Coverage is incomplete',
  );
  fireEvent.change(screen.getByLabelText('Repository'), {
    target: { value: 'alaborderie/second' },
  });
  expect(screen.getByText(/No recent successful analysis/)).toBeInTheDocument();
  fireEvent.click(screen.getByText('View individual scans'));
  expect(screen.getByText(/1 alert across/)).toBeInTheDocument();
});

it('keeps recognized tools visible if the API serves an older scanner list', () => {
  render(
    <Dashboard
      invoke={pending}
      data={[
        { scanner: 'trivy', runs: [run] },
        { scanner: 'retired' as History['scanner'], runs: [] },
      ]}
    />,
  );
  expect(screen.getByRole('option', { name: 'Trivy' })).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('Reload');
});

it('allows retry after a failed request and prevents duplicate clicks', async () => {
  const submit = jest
    .fn()
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue(undefined);
  render(<ScanControl submit={submit} />);
  const button = screen.getByRole('button', { name: 'Scan all repositories' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
  fireEvent.click(button);
  expect(await screen.findByRole('status')).toHaveTextContent('Scan requested');
  expect(button).toBeDisabled();
  expect(submit).toHaveBeenCalledTimes(2);
});

it('pages private findings, confirms a single fix and links to the agent', async () => {
  const alert = {
    key: 'exact-key',
    repository: run.repository,
    scanner: 'betterleaks',
    commit: run.commit,
    ref: 'opaque',
    rule: 'generic-api-key',
    alias: 'masked/1234567890abcdef',
    line: 4,
    severity: 'unknown',
  };
  const invoke = jest
    .fn()
    .mockResolvedValueOnce({ total: 26, findings: [alert] })
    .mockResolvedValueOnce({ total: 26, findings: [{ ...alert, key: 'next' }] })
    .mockResolvedValueOnce({ url: '/cloud-agents/agents/ag_abcdef' });
  render(
    <Dashboard
      invoke={invoke}
      data={[{ scanner: 'betterleaks', runs: [], portfolio: [run] }]}
    />,
  );
  expect(
    await screen.findByText(/masked\/1234567890abcdef:4/),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByText('Next'));
  await screen.findByText('26–26 of 26');
  expect(invoke).toHaveBeenLastCalledWith(
    'get-findings',
    expect.objectContaining({ scope: 'portfolio', offset: 25 }),
  );
  fireEvent.click(screen.getByText('Fix with agent'));
  fireEvent.click(screen.getByText('Cancel'));
  expect(invoke).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText('Fix with agent'));
  fireEvent.click(screen.getByText('Start agent'));
  expect(screen.getByText('Starting…')).toBeDisabled();
  expect(await screen.findByText(/Track agent/)).toHaveAttribute(
    'href',
    '/cloud-agents/agents/ag_abcdef',
  );
  expect(invoke).toHaveBeenLastCalledWith('fix-with-agent', {
    key: 'next',
    scope: 'portfolio',
    confirm: true,
  });
});
