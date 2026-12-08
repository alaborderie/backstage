module.exports = require('@backstage/cli/config/eslint-factory')(__dirname, {
  rules: {
    '@typescript-eslint/no-restricted-imports': [
      'error',
      {
        patterns: [
          {
            group: [
              '@backstage/backend-*',
              '@backstage/plugin-*-backend',
              '@backstage/plugin-*-backend-module-*',
              '@backstage/plugin-*-node',
              '@alaborderie/plugin-*-backend',
              '@alaborderie/plugin-*-backend-module-*',
              '@kubernetes/client-node',
              'backend',
            ],
            message:
              'packages/app is the browser bundle; this package runs in Node. Add backend plugins and modules to packages/backend (`yarn workspace backend add <pkg>`) and register them in packages/backend/src/index.ts. Share types through a -common package.',
          },
        ],
      },
    ],
  },
});
