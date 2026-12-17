import { fireEvent, render, screen } from '@testing-library/react';
import { Dashboard, type History } from './CyberPage';

it('keeps a vanished selection explicit when the history window refreshes', () => {
  const data = (repository: string): History[] => [
    {
      scanner: 'trivy',
      runs: [
        {
          id: 1,
          scannedAt: new Date().toISOString(),
          repository,
          status: 'success',
          counts: { low: 0, medium: 0, high: 0, critical: 0, unknown: 0 },
        },
      ],
    },
  ];
  const { rerender } = render(
    <Dashboard invoke={jest.fn()} data={data('alaborderie/old')} />,
  );
  const select = screen.getByLabelText('Repository');
  fireEvent.change(select, { target: { value: 'alaborderie/old' } });
  rerender(<Dashboard invoke={jest.fn()} data={data('alaborderie/current')} />);
  expect(select).toHaveValue('alaborderie/old');
  expect(screen.getByText(/No recent successful analysis/)).toBeInTheDocument();
});

it('ignores an earlier unknown target after a newer scan for the selected repository', () => {
  const repository = 'alaborderie/current';
  const scannedAt = new Date().toISOString();
  render(
    <Dashboard
      invoke={jest.fn()}
      data={[
        {
          scanner: 'trivy',
          runs: [
            {
              id: 2,
              scannedAt,
              repository,
              status: 'success',
              counts: { low: 0, medium: 0, high: 0, critical: 0, unknown: 0 },
            },
            { id: 1, scannedAt, status: 'error' },
          ],
        },
      ]}
    />,
  );
  fireEvent.change(screen.getByLabelText('Repository'), {
    target: { value: repository },
  });
  expect(
    screen.getByText(/0 alerts across 1 recent analysis/),
  ).not.toHaveTextContent('Coverage is incomplete');
  expect(screen.getByText('Analysis error')).toBeInTheDocument();
});
