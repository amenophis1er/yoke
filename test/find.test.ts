import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let home = '';
const program = (folder: string) => {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'opencode');
  writeFileSync(path, '#!/bin/sh\n'); chmodSync(path, 0o755);
  return path;
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yoke-'));
  vi.stubEnv('HOME', home); vi.stubEnv('PATH', join(home, 'none')); // an app started from the desktop has no agent in it
  vi.resetModules(); // the home folder is looked up when the module loads
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

describe('find', () => {
  it('finds OpenCode where its own installer puts it, before one from elsewhere', async () => {
    program(join(home, '.local/bin'));
    const own = program(join(home, '.opencode/bin'));
    const { find } = await import('../src/find.js');
    expect(await find('opencode')).toBe(own);
  });

  it('takes the one in the PATH first', async () => {
    program(join(home, '.opencode/bin'));
    const chosen = program(join(home, 'mine'));
    vi.stubEnv('PATH', join(home, 'mine'));
    const { find } = await import('../src/find.js');
    expect(await find('opencode')).toBe(chosen);
  });
});

it('puts the folder of a program in its PATH, and none without a full path: it would be the project\'s', async () => {
  const { pathWith } = await import('../src/find.js'); const env = { PATH: '/usr/bin' };
  expect(pathWith('/a/b', env)).toBe('/usr/bin:/a'); expect(pathWith('bin/b', env)).toBe('/usr/bin'); expect(pathWith('b', env)).toBe('/usr/bin');
});
