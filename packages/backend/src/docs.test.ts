import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(__dirname, '../../..');

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

describe('docs', () => {
  it('name no commit SHA', () => {
    const files = [
      join(root, 'README.md'),
      ...markdownFiles(join(root, '.agents')),
    ];
    const hits = files.flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          /\b[0-9a-f]{40}\b/.test(line)
            ? [`${relative(root, file)}:${index + 1}: ${line.trim()}`]
            : [],
        ),
    );
    if (hits.length > 0) {
      throw new Error(
        [
          'Commit SHA in docs: pins live in git; point readers to `git submodule status` or `git log` instead.',
          ...hits,
        ].join('\n'),
      );
    }
  });
});
