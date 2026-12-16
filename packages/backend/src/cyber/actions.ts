import type { AuthService } from '@backstage/backend-plugin-api';
import type { ActionsRegistryService } from '@backstage/backend-plugin-api/alpha';
import { NotAllowedError, ServiceUnavailableError } from '@backstage/errors';
import { OWNER_ENTITY_REF } from '../auth/github';
import type { overview } from './github';
import { scanners } from './report';

export function registerCyberActions(
  registry: ActionsRegistryService,
  auth: AuthService,
  read: () => ReturnType<typeof overview>,
) {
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
      if (
        !auth.isPrincipal(credentials, 'user') ||
        credentials.principal.userEntityRef !== OWNER_ENTITY_REF
      )
        throw new NotAllowedError('Owner only');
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
}
