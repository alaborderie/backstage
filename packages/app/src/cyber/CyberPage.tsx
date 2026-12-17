import { useCallback, useEffect, useState } from 'react';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/frontend-plugin-api';
import styles from './CyberPage.module.css';

const tools = {
  trivy: { name: 'Trivy', action: 'Review the dependency or configuration' },
  opengrep: { name: 'Opengrep', action: 'Review the flagged code' },
  betterleaks: {
    name: 'Betterleaks',
    action: 'Verify the credential and revoke it if exposed',
  },
};
const levels = ['critical', 'high', 'medium', 'low', 'unknown'] as const;
type Level = (typeof levels)[number];
type Scanner = keyof typeof tools;

interface Finding {
  ref: string;
  rule?: string;
  severity: Level;
  path?: string;
  line?: number;
}
interface Run {
  id: number;
  scannedAt: string;
  repository?: string;
  commit?: string;
  status: 'success' | 'running' | 'error' | 'missing' | 'expired';
  counts?: Record<Level, number>;
  findings?: Finding[];
}
export interface History {
  scanner: Scanner;
  runs: Run[];
  portfolio?: Run[] | null;
  unavailable?: boolean;
}

function status(run: Run) {
  if (
    run.status === 'success' &&
    Date.now() - Date.parse(run.scannedAt) > 8 * 24 * 3600_000
  )
    return 'stale';
  return run.status;
}
const labels = {
  success: 'Completed',
  running: 'In progress',
  error: 'Analysis error',
  missing: 'Report missing',
  expired: 'Report expired',
  stale: 'Stale · over 8 days',
  empty: 'No data',
  unavailable: 'GitHub unavailable',
  summaryUnavailable: 'Summary unavailable',
};

function total(run: Run) {
  return run.counts
    ? Object.values(run.counts).reduce((a, b) => a + b, 0)
    : undefined;
}

function timestamp(run: Run) {
  return new Date(run.scannedAt).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

// A failed workflow without a target makes the scope of earlier results uncertain.
function latest({ runs, scanner }: History, repository: string) {
  const seen = new Set<string>();
  const current = [];
  for (const run of runs) {
    if (!run.repository) {
      current.push({ run, scanner });
      break;
    }
    if (seen.has(run.repository)) continue;
    if (repository) return [{ run, scanner }];
    seen.add(run.repository);
    current.push({ run, scanner });
  }
  return current;
}

function Source({
  run,
  finding,
}: {
  run: Pick<Run, 'repository' | 'commit'>;
  finding: Finding & { alias?: string; revision?: string };
}) {
  const { path, line } = finding;
  const root = `https://github.com/${run.repository}`;
  const revision = finding.revision
    ? `${root}/commit/${finding.revision}`
    : `${root}/tree/${run.commit}`;
  const href = path
    ? `${root}/blob/${run.commit}/${path}${line ? `#L${line}` : ''}`
    : revision;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {run.repository} · {path ?? finding.alias ?? 'View revision'}
      {(path || finding.alias) && line ? `:${line}` : ''}
    </a>
  );
}

type Invoke = <T>(name: string, input: object) => Promise<T>;
type Scope = 'portfolio' | 'individual';
interface Alert extends Finding {
  scanner: Scanner;
  repository: string;
  commit: string;
  key: string;
  alias?: string;
  revision?: string;
}
type Page = { total: number; findings: Alert[] };

function Fix({
  alert,
  scope,
  invoke,
}: {
  alert: Alert;
  scope: Scope;
  invoke: Invoke;
}) {
  const [state, setState] = useState<'idle' | 'confirm' | 'pending' | 'error'>(
    'idle',
  );
  const [url, setUrl] = useState('');
  async function send() {
    setState('pending');
    try {
      const agent = await invoke<{ url: string }>('fix-with-agent', {
        scope,
        key: alert.key,
        confirm: true,
      });
      setUrl(agent.url);
    } catch {
      setState('error');
    }
  }
  if (url) return <a href={url}>Track agent ↗</a>;
  if (state === 'confirm')
    return (
      <div>
        <p>
          Start a Flash agent on the default branch of {alert.repository}? It
          can open a pull request.
        </p>
        <div className={styles.filters}>
          <button onClick={send}>Start agent</button>
          <button onClick={() => setState('idle')}>Cancel</button>
        </div>
      </div>
    );
  return (
    <div>
      {state === 'error' && (
        <p role="alert">
          Launch unconfirmed. Check Cloud Agents and refresh Cyber before
          retrying.
        </p>
      )}
      <button
        disabled={state === 'pending'}
        onClick={() => setState('confirm')}
      >
        {state === 'pending' ? 'Starting…' : 'Fix with agent'}
      </button>
    </div>
  );
}

function Findings({
  scope,
  repository,
  scanner,
  invoke,
}: {
  scope: Scope;
  repository: string;
  scanner: string;
  invoke: Invoke;
}) {
  const [severity, setSeverity] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const limit = 25;
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setFailed(false);
    invoke<Page>('get-findings', {
      scope,
      repository: repository || undefined,
      scanner: scanner || undefined,
      severity: severity || undefined,
      offset,
      limit,
    }).then(
      result => {
        if (active) setPage(result);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [scope, repository, scanner, severity, offset, invoke, retry]);
  return (
    <>
      <div className={styles.row}>
        <label>
          Severity
          <select
            value={severity}
            onChange={e => {
              setSeverity(e.target.value);
              setOffset(0);
            }}
          >
            <option value="">All severities</option>
            {levels.map(level => (
              <option key={level}>{level}</option>
            ))}
          </select>
        </label>
        {page && (
          <div className={styles.filters}>
            <span aria-live="polite">
              {page.total
                ? `${offset + 1}–${offset + page.findings.length} of ${
                    page.total
                  }`
                : 'No matching recent findings'}
            </span>
            <button
              disabled={!offset}
              onClick={() => setOffset(offset - limit)}
            >
              Previous
            </button>
            <button
              disabled={offset + limit >= page.total}
              onClick={() => setOffset(offset + limit)}
            >
              Next
            </button>
          </div>
        )}
      </div>
      {failed && (
        <div role="alert">
          Finding details unavailable. Counts are still shown.
          <button onClick={() => setRetry(retry + 1)}>Retry details</button>
        </div>
      )}
      {!failed && !page && <p role="status">Loading findings…</p>}
      <div className={styles.panel}>
        {page?.findings.map(alert => (
          <div key={alert.key} className={styles.entry}>
            <strong data-state={alert.severity}>{alert.severity}</strong>
            <div>
              <Source run={alert} finding={alert} />
              <div>
                {tools[alert.scanner].name} · {alert.rule ?? alert.ref}
              </div>
              <small>{tools[alert.scanner].action}</small>
            </div>
            <Fix alert={alert} invoke={invoke} scope={scope} />
          </div>
        ))}
      </div>
    </>
  );
}

export function Dashboard({
  data: response,
  invoke,
}: {
  data: History[];
  invoke: Invoke;
}) {
  const data = response.filter(h =>
    Object.prototype.hasOwnProperty.call(tools, h.scanner),
  );
  const [individual, setIndividual] = useState(false);
  const batch = data.some(h => h.portfolio !== undefined);
  const portfolio = batch && !individual;
  const histories = portfolio
    ? data.map(h => ({
        scanner: h.scanner,
        runs: h.portfolio ?? [],
        unavailable: h.portfolio === null,
      }))
    : data;
  const [repository, setRepository] = useState('');
  const [selection, setTool] = useState('');
  const tool = data.some(h => h.scanner === selection) ? selection : '';
  const repos = [
    ...new Set(
      histories.flatMap(h =>
        h.runs.flatMap(r => (r.repository ? [r.repository] : [])),
      ),
    ),
  ].sort();
  const selected = histories
    .filter(h => !tool || h.scanner === tool)
    .map(h => ({
      ...h,
      runs: h.runs.filter(
        r => !repository || !r.repository || r.repository === repository,
      ),
    }));
  const current = selected.flatMap(h => latest(h, repository));
  const recent = current.filter(({ run }) => status(run) === 'success');
  const incomplete =
    recent.length < current.length || selected.some(h => !h.runs.length);
  const history = selected
    .flatMap(h => h.runs.map(run => ({ scanner: h.scanner, run })))
    .sort((a, b) => Date.parse(b.run.scannedAt) - Date.parse(a.run.scannedAt));
  const capped = recent.some(({ run }) => (total(run) ?? 0) > 100);
  const count = recent.reduce((n, { run }) => n + (total(run) ?? 0), 0);

  return (
    <>
      {data.length !== response.length && (
        <p role="alert">
          Some scanners are unavailable. Reload the page to update the
          dashboard.
        </p>
      )}
      {batch && (
        <div className={styles.row}>
          <h2>{portfolio ? 'Personal repositories' : 'Individual scans'}</h2>
          <button
            onClick={() => {
              setIndividual(!individual);
              setRepository('');
            }}
          >
            {portfolio ? 'View individual scans' : 'View personal repositories'}
          </button>
        </div>
      )}
      <div className={styles.filters}>
        <label>
          Repository
          <select
            value={repository}
            onChange={e => setRepository(e.target.value)}
          >
            <option value="">All repositories</option>
            {repository && !repos.includes(repository) && (
              <option value={repository}>{repository} (unavailable)</option>
            )}
            {repos.map(repo => (
              <option key={repo}>{repo}</option>
            ))}
          </select>
        </label>
        <label>
          Scanner
          <select value={tool} onChange={e => setTool(e.target.value)}>
            <option value="">All scanners</option>
            {data.map(({ scanner }) => (
              <option key={scanner} value={scanner}>
                {tools[scanner].name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className={styles.grid}>
        {selected.map(h => {
          if (portfolio && !repository && h.runs.length) {
            const valid = h.runs.filter(r => status(r) === 'success');
            const alertsCount = valid.reduce(
              (sum, r) => sum + (total(r) ?? 0),
              0,
            );
            return (
              <article key={h.scanner}>
                <div className={styles.row}>
                  <strong>{tools[h.scanner].name}</strong>
                  <span
                    data-state={
                      valid.length === h.runs.length ? 'success' : 'missing'
                    }
                  >
                    {valid.length} / {h.runs.length} recent
                  </span>
                </div>
                <div>
                  {valid.length
                    ? `${alertsCount} ${alertsCount === 1 ? 'alert' : 'alerts'}`
                    : 'No recent results'}
                </div>
                <small>
                  Latest batch ·{' '}
                  {timestamp(
                    h.runs.reduce((a, b) =>
                      Date.parse(a.scannedAt) > Date.parse(b.scannedAt) ? a : b,
                    ),
                  )}
                </small>
              </article>
            );
          }
          const run = h.runs[0];
          const unavailable = portfolio ? 'summaryUnavailable' : 'unavailable';
          const fallback = h.unavailable ? unavailable : 'empty';
          const state = run ? status(run) : fallback;
          return (
            <article key={h.scanner}>
              <div className={styles.row}>
                <strong>{tools[h.scanner].name}</strong>
                <span data-state={state}>{labels[state]}</span>
              </div>
              <div>{run ? timestamp(run) : '—'}</div>
              <small>
                {run?.repository ??
                  (run ? 'Target unknown' : 'No matching run')}
              </small>
            </article>
          );
        })}
      </div>
      <h2 id="cyber-findings">Latest findings</h2>
      {!recent.length ? (
        <p>No recent successful analysis for this selection.</p>
      ) : (
        <>
          <p>
            {count} {count === 1 ? 'alert' : 'alerts'} across {recent.length}{' '}
            recent {recent.length === 1 ? 'analysis' : 'analyses'}.{' '}
            {incomplete && 'Coverage is incomplete. Check the history below.'}
          </p>
          <div className={styles.metrics}>
            {levels.map(level => (
              <div key={level} data-state={level}>
                <strong>
                  {recent.reduce(
                    (n, { run }) => n + (run.counts?.[level] ?? 0),
                    0,
                  )}
                </strong>{' '}
                {level}
              </div>
            ))}
          </div>
          {!portfolio && capped && (
            <p>Showing up to 100 highest-severity findings per analysis.</p>
          )}
          {count > 0 && (
            <Findings
              key={JSON.stringify([
                portfolio,
                repository,
                tool,
                recent.map(({ run }) => run.id),
              ])}
              scope={portfolio ? 'portfolio' : 'individual'}
              repository={repository}
              scanner={tool}
              invoke={invoke}
            />
          )}
        </>
      )}
      <h2>{portfolio ? 'Results by repository' : 'Run history'}</h2>
      {portfolio ? (
        <p>
          Latest batch, sorted by alert count. Select a repository to filter the
          findings above.
        </p>
      ) : (
        <p>
          Up to eight runs per scanner. Runs with an unknown target stay visible
          for every repository.
        </p>
      )}
      <div className={styles.panel}>
        {(portfolio
          ? [...history].sort(
              (a, b) => (total(b.run) ?? -1) - (total(a.run) ?? -1),
            )
          : history
        ).map(({ scanner, run }) => (
          <div
            className={styles.entry}
            key={`${scanner}-${run.id}-${run.repository}`}
          >
            <a
              target="_blank"
              rel="noopener noreferrer"
              href={`https://github.com/alaborderie/cyber-lab/actions/runs/${run.id}`}
            >
              {tools[scanner].name} ↗
            </a>
            <div>
              {portfolio &&
              run.repository &&
              total(run) &&
              status(run) === 'success' ? (
                <button
                  onClick={() => {
                    setRepository(run.repository!);
                    setTool(scanner);
                    document
                      .getElementById('cyber-findings')
                      ?.scrollIntoView?.();
                  }}
                >
                  {run.repository}
                </button>
              ) : (
                run.repository ?? 'Target unknown'
              )}
              <div>
                <small>
                  {timestamp(run)} {run.commit?.slice(0, 7)}
                </small>
              </div>
            </div>
            <span data-state={status(run)}>
              {labels[status(run)]}
              {run.counts &&
                ` · ${total(run)} ${total(run) === 1 ? 'alert' : 'alerts'}`}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

export function ScanControl({ submit }: { submit: () => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>(
    'idle',
  );
  async function send() {
    setState('sending');
    try {
      await submit();
      setState('sent');
    } catch {
      setState('failed');
    }
  }
  return (
    <div className={styles.row}>
      <div>
        <strong>Weekly scan · Monday at 06:00 UTC</strong>
        <div>
          <small>
            All personal repositories · Trivy, Opengrep and Betterleaks
          </small>
        </div>
        {state === 'sent' && (
          <p role="status">
            Scan requested. Results refresh automatically after publication.
          </p>
        )}
        {state === 'failed' && (
          <p role="alert">Could not request a scan. Try again.</p>
        )}
      </div>
      <button disabled={state === 'sending' || state === 'sent'} onClick={send}>
        {state === 'sending' ? 'Requesting…' : 'Scan all repositories'}
      </button>
    </div>
  );
}

export function CyberPage() {
  const discovery = useApi(discoveryApiRef);
  const client = useApi(fetchApiRef);
  const invoke: Invoke = useCallback(
    async (name: string, input: object) => {
      const base = await discovery.getBaseUrl('cyber');
      const res = await client.fetch(
        `${base}/.backstage/actions/v1/actions/cyber:${name}/invoke`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
      if (!res.ok) throw new Error();
      return (await res.json()).output;
    },
    [client, discovery],
  );
  async function submit() {
    const base = await discovery.getBaseUrl('cyber');
    const res = await client.fetch(`${base}/scan`, { method: 'POST' });
    if (res.status !== 202) throw new Error();
  }
  const [data, setData] = useState<History[]>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const base = await discovery.getBaseUrl('cyber');
        const res = await client.fetch(`${base}/overview?v=2`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error();
        const result: History[] = await res.json();
        if (!controller.signal.aborted) {
          setData(result);
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    load();
    const timer = setInterval(load, 180_000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [client, discovery, refresh]);

  return (
    <div className={styles.page}>
      {error && (
        <div role="alert">
          Unable to load private scans.{' '}
          <button onClick={() => setRefresh(v => v + 1)}>Retry</button>
        </div>
      )}
      {data && (
        <ScanControl key={data[0]?.portfolio?.[0]?.id} submit={submit} />
      )}
      {!error && data && <Dashboard data={data} invoke={invoke} />}{' '}
      {!error && !data && <p role="status">Loading scans…</p>}
    </div>
  );
}
