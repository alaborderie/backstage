import {
  createFrontendPlugin,
  createRouteRef,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import SecurityIcon from '@material-ui/icons/Security';

const root = createRouteRef();
export const cyberPlugin = createFrontendPlugin({
  pluginId: 'cyber',
  title: 'Cyber',
  icon: <SecurityIcon />,
  routes: { root },
  extensions: [
    PageBlueprint.make({
      params: {
        routeRef: root,
        path: '/cyber',
        title: 'Cyber',
        icon: <SecurityIcon />,
        loader: () => import('./CyberPage').then(m => <m.CyberPage />),
      },
    }),
  ],
});
