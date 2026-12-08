import type { SchedulerServiceTaskFunction } from '@backstage/backend-plugin-api';
import {
  mockServices,
  startTestBackend,
  type TestBackend,
} from '@backstage/backend-test-utils';
import {
  catalogProcessingExtensionPoint,
  type EntityProvider,
} from '@backstage/plugin-catalog-node';
import { defaultClusterReader } from './cluster';
import { readRepositories } from './github';
import type { ClusterSnapshot, Repository } from './model';
import catalogModuleInventory from './index';

jest.mock('./github', () => ({
  octokitRepositories: jest.fn(),
  readRepositories: jest.fn(),
}));
jest.mock('./cluster', () => ({ defaultClusterReader: jest.fn() }));

const repository: Repository = {
  owner: 'alaborderie',
  name: 'app',
  url: 'https://github.com/alaborderie/app',
  defaultBranch: 'main',
  archived: false,
  fork: false,
  private: false,
  topics: [],
};

const snapshot: ClusterSnapshot = {
  namespaces: ['default'],
  workloads: [
    {
      kind: 'Deployment',
      namespace: 'default',
      name: 'app',
      images: ['ghcr.io/alaborderie/app:latest'],
      labels: {},
      podLabels: { app: 'app' },
      envValues: [],
      replicas: { desired: 1, ready: 1 },
      ownedByCronJob: false,
    },
  ],
  services: [],
  ingressRoutes: [],
};

const repositoryEntity = expect.objectContaining({
  entity: expect.objectContaining({
    metadata: expect.objectContaining({
      name: 'app',
      namespace: 'alaborderie',
    }),
  }),
});
const workloadLinkedToRepository = expect.objectContaining({
  entity: expect.objectContaining({
    spec: expect.objectContaining({
      subcomponentOf: 'component:alaborderie/app',
    }),
  }),
});

const readGithub = jest.mocked(readRepositories);
const readCluster = jest.fn<Promise<ClusterSnapshot>, []>();
jest.mocked(defaultClusterReader).mockReturnValue(readCluster);

let backend: TestBackend | undefined;

async function startInventory() {
  const providers: EntityProvider[] = [];
  let task: SchedulerServiceTaskFunction | undefined;
  const logger = mockServices.logger.mock();
  backend = await startTestBackend({
    extensionPoints: [
      [
        catalogProcessingExtensionPoint,
        {
          addEntityProvider: (
            ...added: Array<EntityProvider | EntityProvider[]>
          ) => {
            providers.push(...added.flat());
          },
        },
      ],
    ],
    features: [
      catalogModuleInventory,
      logger.factory,
      mockServices.rootConfig.factory({
        data: {
          inventory: {
            github: {
              owners: [
                { login: 'alaborderie', entityRef: 'user:default/alaborderie' },
              ],
            },
          },
        },
      }),
      mockServices.scheduler.mock({
        scheduleTask: async definition => {
          task = definition.fn as SchedulerServiceTaskFunction;
        },
      }).factory,
    ],
  });

  const mutations = async (name: string) => {
    const applyMutation = jest.fn();
    await providers
      .find(p => p.getProviderName() === name)!
      .connect({ applyMutation, refresh: jest.fn() });
    return applyMutation;
  };
  return {
    refresh: () => task!(new AbortController().signal),
    github: await mutations('inventory-github'),
    cluster: await mutations('inventory-k3s'),
    warn: logger.warn,
  };
}

beforeEach(() => {
  readGithub.mockReset();
  readCluster.mockReset();
});

afterEach(async () => {
  await backend?.stop();
  backend = undefined;
});

describe('catalogModuleInventory refresh', () => {
  it('replaces both providers after successful reads', async () => {
    readGithub.mockResolvedValue({
      repositories: [repository],
      ownersWithoutInstallation: [],
    });
    readCluster.mockResolvedValue(snapshot);
    const { refresh, github, cluster } = await startInventory();

    await refresh();

    expect(github).toHaveBeenCalledTimes(1);
    expect(github).toHaveBeenCalledWith({
      type: 'full',
      entities: [repositoryEntity],
    });
    expect(cluster).toHaveBeenCalledTimes(1);
    expect(cluster).toHaveBeenCalledWith({
      type: 'full',
      entities: expect.arrayContaining([workloadLinkedToRepository]),
    });
  });

  it('keeps the last GitHub entities and refreshes the cluster with the last repositories when GitHub fails', async () => {
    readGithub.mockResolvedValueOnce({
      repositories: [repository],
      ownersWithoutInstallation: [],
    });
    readCluster.mockResolvedValue(snapshot);
    const { refresh, github, cluster, warn } = await startInventory();
    await refresh();
    const failure = new Error('GitHub is down');
    readGithub.mockRejectedValueOnce(failure);

    await refresh();

    expect(github).toHaveBeenCalledTimes(1);
    expect(cluster).toHaveBeenCalledTimes(2);
    expect(cluster).toHaveBeenLastCalledWith({
      type: 'full',
      entities: expect.arrayContaining([workloadLinkedToRepository]),
    });
    expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
  });

  it('keeps the last cluster entities when the cluster read fails', async () => {
    readGithub.mockResolvedValue({
      repositories: [repository],
      ownersWithoutInstallation: [],
    });
    readCluster.mockResolvedValueOnce(snapshot);
    const { refresh, github, cluster, warn } = await startInventory();
    await refresh();
    const failure = new Error('cluster unreachable');
    readCluster.mockRejectedValueOnce(failure);

    await refresh();

    expect(github).toHaveBeenCalledTimes(2);
    expect(cluster).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
  });

  it('skips the cluster read when GitHub fails before any repository list', async () => {
    readGithub.mockRejectedValue(new Error('GitHub is down'));
    readCluster.mockResolvedValue(snapshot);
    const { refresh, github, cluster } = await startInventory();

    await refresh();

    expect(github).not.toHaveBeenCalled();
    expect(readCluster).not.toHaveBeenCalled();
    expect(cluster).not.toHaveBeenCalled();
  });
});
