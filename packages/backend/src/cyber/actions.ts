import type {
  AuthService,
  BackstageCredentials,
} from '@backstage/backend-plugin-api';
import type { ActionsRegistryService } from '@backstage/backend-plugin-api/alpha';
import { NotAllowedError, ServiceUnavailableError } from '@backstage/errors';
import { OWNER_ENTITY_REF } from '../auth/github';
import type { overview } from './github';
import { fresh, selectAlert, type findingReader } from './findings';
import type { agentLauncher } from './fix';
import { scanners, severities } from './report';

export function registerCyberActions(
  registry: ActionsRegistryService,
  auth: AuthService,
  read: () => ReturnType<typeof overview>,
  findings: ReturnType<typeof findingReader>,
  launch: ReturnType<typeof agentLauncher>,
) {
  function owner(credentials: BackstageCredentials) {
    if (
      !auth.isPrincipal(credentials, 'user') ||
      credentials.principal.userEntityRef !== OWNER_ENTITY_REF
    )
      throw new NotAllowedError('Owner only');
  }
  registry.register({
    name: 'get-overview',
    title: 'Read Cyber scan reports',
    description:
      'Read the owner’s Cyber dashboard. Portfolio returns weekly severity counts by repository. Individual returns workflow history with up to 100 sanitized findings on the latest successful targets. Unknown targets remain visible. Missing, stale or failed results do not mean zero alerts. Pagination applies per scanner.',
    attributes: { readOnly: true, destructive: false, idempotent: true },
    schema: {
      input: z =>
        z.object({
          scope: z
            .enum(['portfolio', 'individual'])
            .optional()
            .default('portfolio'),
          scanner: z.enum(scanners).optional(),
          repository: z
            .string()
            .regex(/^alaborderie\/[a-zA-Z0-9._-]{1,100}$/)
            .optional()
            .describe('Exact owner/name'),
          offset: z.number().int().min(0).optional().default(0),
          limit: z.number().int().min(1).max(25).optional().default(10),
        }),
      output: z =>
        z.object({
          scope: z.string(),
          scanners: z.array(
            z.object({
              scanner: z.string(),
              unavailable: z.boolean(),
              total: z.number(),
              rows: z.array(z.object({ stale: z.boolean() }).passthrough()),
            }),
          ),
        }),
    },
    action: async ({ credentials, input }) => {
      owner(credentials);
      const data = await read().catch(() => {
        throw new ServiceUnavailableError('Cyber reports unavailable');
      });
      const { scope, scanner, repository, offset, limit } = input;
      return {
        output: {
          scope,
          scanners: data
            .filter(item => !scanner || item.scanner === scanner)
            .map(item => {
              const individual = scope === 'individual';
              const source = individual ? item.runs : item.portfolio;
              const matches = (source ?? []).filter(
                row =>
                  !repository ||
                  !('repository' in row) ||
                  !row.repository ||
                  row.repository.toLowerCase() === repository.toLowerCase(),
              );
              return {
                scanner: item.scanner,
                unavailable: individual ? Boolean(item.unavailable) : !source,
                total: matches.length,
                rows: matches.slice(offset, offset + limit).map(row => ({
                  ...row,
                  stale:
                    Date.now() - Date.parse(row.scannedAt) > 8 * 24 * 3600_000,
                })),
              };
            }),
        },
      };
    },
  });
  registry.register({
    name: 'get-findings',
    title: 'Read Cyber findings',
    description:
      'Page through recent successful owner scans, highest severity first. Use the returned key and scope to request a fix. Individual reports include up to 100 findings each. Check get-overview for incomplete coverage.',
    attributes: { readOnly: true, destructive: false, idempotent: true },
    schema: {
      input: z =>
        z.object({
          scope: z.enum(['portfolio', 'individual']).default('portfolio'),
          scanner: z.enum(scanners).optional(),
          repository: z
            .string()
            .regex(/^alaborderie\/[a-zA-Z0-9._-]{1,100}$/)
            .optional(),
          severity: z.enum(severities).optional(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(100).default(25),
        }),
      output: z =>
        z.object({
          scope: z.string(),
          total: z.number(),
          findings: z.array(
            z.object({
              key: z.string(),
              ref: z.string(),
              scanner: z.string(),
              repository: z.string(),
              runId: z.number(),
              commit: z.string(),
              scannedAt: z.string(),
              severity: z.string(),
              rule: z.string().optional(),
              path: z.string().optional(),
              line: z.number().optional(),
              alias: z.string().optional(),
              revision: z.string().optional(),
            }),
          ),
        }),
    },
    action: async ({ credentials, input }) => {
      owner(credentials);
      const { scope, scanner, repository, severity, offset, limit } = input;
      const matches = (await findings(scope))
        .filter(
          a =>
            fresh(a) &&
            (!scanner || scanner === a.scanner) &&
            (!repository ||
              repository.toLowerCase() === a.repository.toLowerCase()) &&
            (!severity || severity === a.severity),
        )
        .sort(
          (a, b) =>
            severities.indexOf(a.severity) - severities.indexOf(b.severity),
        );
      return {
        output: {
          scope,
          total: matches.length,
          findings: matches.slice(offset, offset + limit),
        },
      };
    },
  });
  registry.register({
    name: 'fix-with-agent',
    title: 'Fix with agent',
    description:
      'After explicit owner confirmation start one Flash Cloud Agent on the repository default branch for a recent cyber.get-findings key. May create a pull request. Never pass a prompt, secret or repository.',
    attributes: { readOnly: false, destructive: false, idempotent: false },
    schema: {
      input: z =>
        z
          .object({
            scope: z.enum(['portfolio', 'individual']),
            key: z.string().regex(/^[a-f0-9]{64}$/),
            confirm: z.literal(true),
          })
          .strict(),
      output: z =>
        z.object({ id: z.string(), status: z.string(), url: z.string() }),
    },
    action: async ({ credentials, input }) => {
      owner(credentials);
      const alert = selectAlert(await findings(input.scope), input.key);
      return { output: await launch(alert, credentials) };
    },
  });
}
