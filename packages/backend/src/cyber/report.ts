import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { crc32 } from 'node:zlib';
import { fromBuffer, type Entry } from 'yauzl';
import { z } from 'zod';

export const scanners = ['trivy', 'opengrep', 'betterleaks'] as const;
export type Scanner = (typeof scanners)[number];
export const severities = [
  'critical',
  'high',
  'medium',
  'low',
  'unknown',
] as const;

const text = z.string().trim().min(1);
const report = z.strictObject({
  schemaVersion: z.literal(1),
  scanner: z.enum(scanners),
  repository: z
    .string()
    .regex(/^alaborderie\/(?!\.{1,2}$)[a-zA-Z0-9._-]{1,100}$/),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  scannedAt: z.iso
    .datetime()
    .refine(value => Date.parse(value) <= Date.now() + 300_000),
  status: z.enum(['success', 'error']),
  findings: z.array(
    z.strictObject({
      id: text,
      ruleId: text,
      severity: z.enum(severities),
      title: text,
      path: z
        .string()
        .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\r\n]+$/)
        .refine(path => !path.includes('\0')),
      line: z.int().positive().optional(),
      url: z.url({ protocol: /^https$/ }).optional(),
    }),
  ),
});

// The archive never touches disk. yauzl enforces the declared size while inflating.
export function unpack(
  bytes: Buffer,
  maxExpanded = 4 * 1024 * 1024,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    fromBuffer(
      bytes,
      { lazyEntries: true, strictFileNames: true },
      (error, zip) => {
        if (error) {
          reject(error);
          return;
        }
        if (zip.entryCount !== 1) {
          reject(new Error('Invalid archive'));
          return;
        }
        zip.once('error', reject);
        zip.once('entry', (entry: Entry) => {
          if (
            entry.fileName !== 'report.json' ||
            entry.uncompressedSize > maxExpanded
          ) {
            reject(new Error('Invalid entry'));
            return;
          }
          zip.openReadStream(entry, (err, stream) => {
            if (err) {
              reject(err);
              return;
            }
            buffer(stream)
              .then(data => {
                if (crc32(data) !== entry.crc32)
                  throw new Error('Invalid checksum');
                return JSON.parse(data.toString('utf8'));
              })
              .then(resolve, reject);
          });
        });
        zip.readEntry();
      },
    );
  });
}

// Never forward free text, scanner URLs or raw IDs. Only link ordinary source
// paths. For unusual names, the UI links to the revision instead.
export function location(path: string) {
  return path.length <= 240 &&
    path
      .split('/')
      .every(
        part =>
          /^[\w.@-]{1,64}$/.test(part) &&
          part !== '.' &&
          part !== '..' &&
          !/[a-zA-Z0-9]{24}|github_pat_|gh[pousr]_|AKIA/.test(part),
      )
    ? path
    : undefined;
}

export function safeRule(rule: string, scanner: Scanner) {
  if (/github_pat_|gh[pousr]_|AKIA/.test(rule)) return undefined;
  if (scanner !== 'trivy')
    return /^[a-zA-Z0-9._-]{1,300}$/.test(rule) ? rule : undefined;
  return /^(?:[A-Z][A-Z0-9-]{0,24}[0-9]{2,12}|GHSA-(?:[a-z0-9]{4}-){2}[a-z0-9]{4}|trivy-[a-f0-9]{16})$/.test(
    rule,
  )
    ? rule
    : undefined;
}

export function projectReport(input: unknown, scanner: Scanner) {
  const data = report.parse(input);
  if (data.scanner !== scanner) throw new Error('Scanner mismatch');
  const { repository, commit, scannedAt } = data;
  if (data.status === 'error')
    return { repository, scannedAt, status: 'error' as const };

  const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  for (const finding of data.findings) counts[finding.severity]++;
  const findings = data.findings
    .sort(
      (a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity),
    )
    .slice(0, 100)
    .map(({ id, ruleId, severity, path, line }) => ({
      ref: createHash('sha256').update(id).digest('hex').slice(0, 12),
      rule: safeRule(ruleId, scanner),
      ...(scanner === 'betterleaks' &&
        /^masked\/[a-f0-9]{16}$/.test(path) && { alias: path }),
      severity,
      // Betterleaks publishes masked aliases, never source paths.
      path: scanner === 'betterleaks' ? undefined : location(path),
      line,
    }));
  return {
    repository,
    commit,
    scannedAt,
    status: 'success' as const,
    counts,
    findings,
  };
}

const aggregate = z.tuple([
  report.shape.scannedAt,
  z.array(z.int().min(0).max(10_000_000)).length(severities.length).nullable(),
]);
const portfolio = z
  .array(
    z.strictObject({
      repository: report.shape.repository,
      commit: report.shape.commit,
      trivy: aggregate,
      opengrep: aggregate,
      betterleaks: aggregate,
    }),
  )
  .min(1)
  .max(500);

export function projectPortfolio(input: unknown, id: number) {
  const rows = portfolio.parse(input);
  if (new Set(rows.map(r => r.repository.toLowerCase())).size !== rows.length)
    throw new Error('Duplicate repository');
  return (scanner: Scanner) =>
    rows.map(row => {
      const [scannedAt, counts] = row[scanner];
      const base = {
        id,
        repository: row.repository,
        commit: row.commit,
        scannedAt,
      };
      if (!counts) return { ...base, status: 'error' };
      return {
        ...base,
        status: 'success',
        counts: Object.fromEntries(
          severities.map((level, i) => [level, counts[i]]),
        ),
      };
    });
}
