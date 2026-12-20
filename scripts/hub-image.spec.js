import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Lives in scripts/ because hub specs run without dev dependencies at release.
const hub = join(dirname(fileURLToPath(import.meta.url)), '../hub');

test('the container image ships every file the hub imports', () => {
  // The Dockerfile copies hub/*.js and .dockerignore drops the specs.
  const shipped = readdirSync(hub).filter(
    (name) => name.endsWith('.js') && !name.endsWith('.spec.js')
  );
  assert.ok(shipped.includes('local-gateway.js'));
  for (const name of shipped) {
    const { importedFiles } = ts.preProcessFile(
      readFileSync(join(hub, name), 'utf8'),
      true,
      true
    );
    for (const { fileName } of importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const target = relative(hub, resolve(hub, fileName));
      assert.ok(
        shipped.includes(target),
        `hub/${name} imports ${fileName}, which the image does not contain, so the hub container exits at start. ` +
          'Import only hub/*.js, or add the file to both the Dockerfile COPY and .dockerignore.'
      );
    }
  }
});
