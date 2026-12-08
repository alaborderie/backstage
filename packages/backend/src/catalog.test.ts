import {
  apiEntityV1alpha1Validator,
  componentEntityV1alpha1Validator,
  DefaultNamespaceEntityPolicy,
  domainEntityV1alpha1Validator,
  EntityPolicies,
  FieldFormatEntityPolicy,
  groupEntityV1alpha1Validator,
  locationEntityV1alpha1Validator,
  NoForeignRootFieldsEntityPolicy,
  parseEntityRef,
  resourceEntityV1alpha1Validator,
  SchemaValidEntityPolicy,
  stringifyEntityRef,
  systemEntityV1alpha1Validator,
  userEntityV1alpha1Validator,
  type Entity,
} from '@backstage/catalog-model';
import { templateEntityV1beta3Validator } from '@backstage/plugin-scaffolder-common';
import { globSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parse, parseAllDocuments } from 'yaml';
import { OWNER_ENTITY_REF } from './auth/github';

const root = resolve(__dirname, '../../..');
const backendDir = resolve(root, 'packages/backend');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');

const catalogFiles = globSync(
  ['catalog-info.yaml', 'catalog/*.yaml', 'catalog/templates/*.yaml'],
  { cwd: root },
).sort();

const documents = catalogFiles.flatMap(file =>
  parseAllDocuments(read(file)).map((doc, index) => {
    const [error] = doc.errors;
    if (error) {
      throw new Error(`${file}: ${error.message}`);
    }
    return {
      file,
      label: `${file} document ${index + 1}`,
      entity: doc.toJS() as Entity,
    };
  }),
);

const policy = EntityPolicies.allOf([
  new DefaultNamespaceEntityPolicy(),
  new NoForeignRootFieldsEntityPolicy(),
  new FieldFormatEntityPolicy(),
  new SchemaValidEntityPolicy(),
]);

const kindValidators = [
  apiEntityV1alpha1Validator,
  componentEntityV1alpha1Validator,
  domainEntityV1alpha1Validator,
  groupEntityV1alpha1Validator,
  locationEntityV1alpha1Validator,
  resourceEntityV1alpha1Validator,
  systemEntityV1alpha1Validator,
  userEntityV1alpha1Validator,
  templateEntityV1beta3Validator,
];

const normalize = (ref: string, defaultKind: string) =>
  stringifyEntityRef(
    parseEntityRef(ref, { defaultKind, defaultNamespace: 'default' }),
  ).toLocaleLowerCase('en-US');

const refFields: Array<[field: string, defaultKind: string]> = [
  ['owner', 'group'],
  ['memberOf', 'group'],
  ['members', 'user'],
  ['children', 'group'],
  ['parent', 'group'],
];

describe('committed catalog files', () => {
  it('exist', () => {
    expect(catalogFiles).toEqual(
      expect.arrayContaining(['catalog-info.yaml', 'catalog/org.yaml']),
    );
    expect(
      catalogFiles.filter(file => file.startsWith('catalog/templates/')),
    ).not.toEqual([]);
  });

  it('pass the validators the catalog applies to each kind', async () => {
    const problems: string[] = [];
    for (const { label, entity } of documents) {
      const where = `${label} (${entity?.kind}:${entity?.metadata?.name})`;
      try {
        await policy.enforce(entity);
        let accepted = false;
        for (const validator of kindValidators) {
          if (await validator.check(entity)) {
            accepted = true;
            break;
          }
        }
        if (!accepted) {
          problems.push(
            `${where}: no catalog validator accepts apiVersion ${entity.apiVersion} kind ${entity.kind}. Use a kind and apiVersion Backstage registers.`,
          );
        }
      } catch (error) {
        problems.push(
          `${where}: ${
            (error as Error).message
          }. Fix the entity so the catalog accepts it.`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it('point every owner and membership ref at a User or Group in catalog/org.yaml', () => {
    const known = new Set(
      documents
        .filter(({ file }) => file === 'catalog/org.yaml')
        .filter(({ entity }) => ['User', 'Group'].includes(entity.kind))
        .map(({ entity }) => normalize(stringifyEntityRef(entity), 'user')),
    );
    const config = parse(read('app-config.yaml'));
    const refs: Array<{ where: string; ref: string; defaultKind: string }> = [
      ...documents.flatMap(({ label, entity }) =>
        refFields.flatMap(([field, defaultKind]) =>
          [entity.spec?.[field] ?? []].flat().map(ref => ({
            where: `${label} spec.${field}`,
            ref: String(ref),
            defaultKind,
          })),
        ),
      ),
      ...(config.inventory?.github?.owners ?? []).map(
        (owner: { entityRef: string }, index: number) => ({
          where: `app-config.yaml inventory.github.owners[${index}].entityRef`,
          ref: owner.entityRef,
          defaultKind: 'group',
        }),
      ),
      {
        where: 'app-config.yaml inventory.kubernetes.owner',
        ref: config.inventory?.kubernetes?.owner,
        defaultKind: 'group',
      },
      {
        where: 'packages/backend/src/auth/github.ts OWNER_ENTITY_REF',
        ref: OWNER_ENTITY_REF,
        defaultKind: 'user',
      },
    ];
    const problems = refs
      .filter(
        ({ ref, defaultKind }) =>
          typeof ref !== 'string' || !known.has(normalize(ref, defaultKind)),
      )
      .map(
        ({ where, ref }) =>
          `${where}: ${ref} is not a User or Group in catalog/org.yaml. Define it there or fix the ref; GitHub sign-in fails closed when the owner user is missing.`,
      );
    expect(problems).toEqual([]);
  });

  it('load the same files in development and production', () => {
    const targets = (file: string, cwd: string) =>
      globSync(
        (parse(read(file)).catalog?.locations ?? []).map(
          (location: { target: string }) => resolve(cwd, location.target),
        ),
      )
        .map(path => relative(root, path))
        .sort();
    const development = targets('app-config.yaml', backendDir);
    const production = targets('app-config.production.yaml', root);
    const problems =
      development.length === 0 || development.join() !== production.join()
        ? [
            `catalog.locations differ or are empty. app-config.yaml (from packages/backend) loads [${development.join(
              ', ',
            )}]; app-config.production.yaml (from the repo root, the image's /app) loads [${production.join(
              ', ',
            )}]. Make both name the same files.`,
          ]
        : [];
    expect(problems).toEqual([]);
  });
});
