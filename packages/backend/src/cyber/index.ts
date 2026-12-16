import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { NotAllowedError } from '@backstage/errors';
import Router from 'express-promise-router';
import { OWNER_ENTITY_REF } from '../auth/github';
import { overview } from './github';

export default createBackendPlugin({
  pluginId: 'cyber',
  register(reg) {
    reg.registerInit({
      deps: {
        config: coreServices.rootConfig,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
      },
      async init({ config, httpRouter, httpAuth }) {
        const router = Router();
        let cache:
          | { until: number; data: ReturnType<typeof overview> }
          | undefined;
        router.get('/overview', async (req, res) => {
          res.set('Cache-Control', 'private, no-store');
          const { principal } = await httpAuth.credentials(req, {
            allow: ['user'],
          });
          if (principal.userEntityRef !== OWNER_ENTITY_REF)
            throw new NotAllowedError('Owner only');
          try {
            if (!cache || cache.until <= Date.now()) {
              cache = { until: Date.now() + 120_000, data: overview(config) };
            }
            res.json(await cache.data);
          } catch {
            cache = undefined;
            res.status(503).json({ error: 'Cyber reports unavailable' });
          }
        });
        httpRouter.use(router);
      },
    });
  },
});
