import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

const root = resolve(__dirname, '../../..');
const configFiles = readdirSync(root)
  .filter(file => /^app-config.*\.yaml$/.test(file))
  .sort();
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');

describe('committed app-config files', () => {
  it('exist at the repo root', () => {
    expect(configFiles).toContain('app-config.yaml');
    expect(configFiles).toContain('app-config.production.yaml');
  });

  it('never enable guest sign-in', () => {
    const problems = configFiles
      .filter(file => parse(read(file))?.auth?.providers?.guest !== undefined)
      .map(
        file =>
          `${file} sets auth.providers.guest. Remove it: guest sign-in belongs only in a runtime config passed with --config, as scripts/start-*-check.sh do.`,
      );
    expect(problems).toEqual([]);
  });

  it('reference only environment variables that README documents', () => {
    const documented = new Set(
      [...read('README.md').matchAll(/^\|\s*`([A-Za-z0-9_]+)`\s*\|/gm)].map(
        match => match[1],
      ),
    );
    const problems = configFiles.flatMap(file =>
      [...new Set([...read(file).matchAll(/\$\{(\w+)\}/g)].map(m => m[1]))]
        .filter(name => !documented.has(name))
        .map(
          name =>
            `${file} references \${${name}}, which README.md does not document. Add a \`${name}\` row to README's environment variable tables.`,
        ),
    );
    expect(problems).toEqual([]);
  });
});
