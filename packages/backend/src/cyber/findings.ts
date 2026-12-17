import { createHash } from 'node:crypto';
import type { Config } from '@backstage/config';
import { InputError, ServiceUnavailableError } from '@backstage/errors';
import { z } from 'zod';
import { downloadFindings, type overview } from './github';
import {
  location,
  safeRule,
  scanners,
  severities,
  type Scanner,
} from './report';

export type Scope = 'individual' | 'portfolio';
type Overview = Awaited<ReturnType<typeof overview>>;
const item = z.tuple([
  z.string().regex(/^[a-f0-9]{16}$/),
  z.enum(severities),
  z.string().max(300).nullable(),
  z.string().max(240).nullable(),
  z.int().positive().nullable(),
  z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .nullable(),
]);
const group = z.tuple([
  z.string(),
  z.enum(scanners),
  z.string(),
  z.string(),
  z.array(item),
]);
type Group = z.infer<typeof group>;
type Finding = {
  ref: string;
  severity: (typeof severities)[number];
  rule?: string;
  path?: string;
  line?: number;
  alias?: string;
  revision?: string;
};
type Context = {
  repository: string;
  scanner: Scanner;
  runId: number;
  commit: string;
  scannedAt: string;
};
export type Alert = Context & Finding & { key: string };

function identify(context: Context, finding: Finding, index: number): Alert {
  const data = { ...context, ...finding };
  const key = createHash('sha256')
    .update(JSON.stringify([data, index]))
    .digest('hex');
  return { ...data, key };
}

function project(
  [ref, severity, rule, path, line, revision]: Group[4][number],
  scanner: Scanner,
): Finding {
  const history = scanner === 'betterleaks';
  return {
    ref,
    severity,
    rule: rule ? safeRule(rule, scanner) : undefined,
    line: line ?? undefined,
    path: !history && path ? location(path) : undefined,
    alias:
      history &&
      path &&
      /^(masked\/[a-f0-9]{16}|git\/(?:commit|tag)-message)$/.test(path)
        ? path
        : undefined,
    revision: history && revision ? revision : undefined,
  };
}

export function portfolioAlerts(data: Overview, raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 1500) throw new Error();
  const groups = new Map<string, Group>();
  for (const value of raw) {
    const row = group.parse(value);
    const key = `${row[0]}:${row[1]}`;
    if (groups.has(key)) throw new Error();
    groups.set(key, row);
  }
  const alerts: Alert[] = [];
  for (const { scanner, portfolio } of data) {
    for (const run of portfolio ?? []) {
      if (!('counts' in run)) throw new Error();
      const { repository, commit, scannedAt, id: runId, counts } = run;
      const key = `${repository}:${scanner}`;
      const row = groups.get(key);
      if (!counts || !row || row[2] !== commit || row[3] !== scannedAt)
        throw new Error();
      groups.delete(key);
      const remaining = { ...counts };
      row[4].forEach((value, i) => {
        const finding = project(value, scanner);
        remaining[finding.severity] = (remaining[finding.severity] ?? 0) - 1;
        alerts.push(
          identify(
            { scanner, repository, commit, scannedAt, runId },
            finding,
            i,
          ),
        );
      });
      if (Object.values(remaining).some(n => n !== 0)) throw new Error();
    }
  }
  if (groups.size) throw new Error();
  return alerts;
}

function individualAlerts(data: Overview) {
  const alerts: Alert[] = [];
  for (const { scanner, runs } of data) {
    const seen = new Set<string>();
    for (const run of runs) {
      const { repository, scannedAt, id: runId } = run;
      if (!repository) break;
      if (seen.has(repository)) continue;
      seen.add(repository);
      if (run.status !== 'success' || !run.findings || !run.commit) continue;
      const context = {
        scanner,
        repository,
        scannedAt,
        runId,
        commit: run.commit,
      };
      run.findings.forEach((finding, i) =>
        alerts.push(identify(context, finding, i)),
      );
    }
  }
  return alerts;
}

export function findingReader(config: Config, read: () => Promise<Overview>) {
  let cache: { snapshot: Overview; alerts: Promise<Alert[]> } | undefined;
  return async (scope: Scope) => {
    try {
      const data = await read();
      if (scope === 'individual') return individualAlerts(data);
      const id = data[0]?.portfolio?.[0]?.id;
      if (!id) throw new Error();
      if (cache?.snapshot !== data) {
        const alerts = downloadFindings(config, id).then(raw =>
          portfolioAlerts(data, raw),
        );
        cache = { snapshot: data, alerts };
        alerts.catch(() => {
          if (cache?.alerts === alerts) cache = undefined;
        });
      }
      return await cache.alerts;
    } catch {
      throw new ServiceUnavailableError('Cyber findings unavailable');
    }
  };
}

export function fresh(alert: Alert) {
  return Date.now() - Date.parse(alert.scannedAt) <= 8 * 24 * 3600_000;
}

export function selectAlert(alerts: Alert[], key: string) {
  const alert = alerts.find(a => a.key === key);
  if (!alert || !fresh(alert))
    throw new InputError('Finding unavailable or stale. Refresh Cyber.');
  return alert;
}
