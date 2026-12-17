import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { actionsRegistryServiceRef } from '@backstage/backend-plugin-api/alpha';
import { registerCyberActions } from './actions';
import { NotAllowedError } from '@backstage/errors';
import Router from 'express-promise-router';
import { OWNER_ENTITY_REF } from '../auth/github';
import { findingReader } from './findings';
import { agentLauncher } from './fix';
import { overview, requestScan } from './github';

export default createBackendPlugin({
  pluginId: 'cyber',
  register(reg) {
    reg.registerInit({
      deps: {
        config: coreServices.rootConfig,
        auth: coreServices.auth,
        discovery: coreServices.discovery,
        registry: actionsRegistryServiceRef,
        scheduler: coreServices.scheduler,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
      },
      async init({
        config,
        auth,
        discovery,
        registry,
        httpRouter,
        httpAuth,
        scheduler,
      }) {
        if (config.getOptionalBoolean('cyber.weeklyScan')) {
          await scheduler.scheduleTask({
            id: 'personal-repository-scan',
            scope: 'global',
            frequency: { cron: '0 6 * * 1' },
            timeout: { minutes: 2 },
            fn: async () => {
              try {
                await requestScan(config);
              } catch {
                throw new Error('Unable to request the weekly Cyber scan');
              }
            },
          });
        }
        const router = Router();
        let cache:
          | { until: number; data: ReturnType<typeof overview> }
          | undefined;
        async function read() {
          if (!cache || cache.until <= Date.now()) {
            cache = { until: Date.now() + 120_000, data: overview(config) };
          }
          const current = cache;
          try {
            return await current.data;
          } catch (error) {
            if (cache === current) cache = undefined;
            throw error;
          }
        }
        registerCyberActions(
          registry,
          auth,
          read,
          findingReader(config, read),
          agentLauncher(config, auth, discovery),
        );
        router.use(['/scan', '/overview'], async (req, res, next) => {
          res.set('Cache-Control', 'private, no-store');
          const { principal } = await httpAuth.credentials(req, {
            allow: ['user'],
          });
          if (principal.userEntityRef !== OWNER_ENTITY_REF)
            throw new NotAllowedError('Owner only');
          next();
        });
        router.post('/scan', async (_req, res) => {
          try {
            await requestScan(config);
            res.status(202).end();
          } catch {
            res.status(503).json({ error: 'Scan request unavailable' });
          }
        });
        router.get('/overview', async (req, res) => {
          try {
            const rows = await read();
            // Already-open tabs poll the unversioned route and cannot render new tools.
            res.json(
              req.query.v === '2'
                ? rows
                : rows
                    .filter(
                      row =>
                        row.scanner === 'trivy' ||
                        row.scanner === 'betterleaks',
                    )
                    .map(({ portfolio: _portfolio, ...row }) => row),
            );
          } catch {
            res.status(503).json({ error: 'Cyber reports unavailable' });
          }
        });
        httpRouter.use(router);
      },
    });
  },
});
