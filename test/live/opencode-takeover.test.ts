import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { folder, until } from '../scenarios.js';

// OpenCode's own server goes on with sessions that look interrupted. The real OpenCode, with a home and a database of
// its own and a stand-in for the model: nobody's sessions are touched, and nothing is paid.
const home = folder(); const tmp = folder();
const requests: string[] = [];
let model: Server;
const started: ChildProcess[] = [];
const env = () => ({
  PATH: process.env.PATH, TMPDIR: tmp, HOME: home, OPENCODE_TEST_HOME: home, OPENCODE_DISABLE_AUTOUPDATE: '1',
  XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
});
/** An app of its own, that can be killed. Its imports end in .js, and are of our .ts files. */
const sources = `import { registerHooks } from 'node:module';
registerHooks({ resolve: (name, context, next) => next(name.startsWith('.') && context.parentURL?.endsWith('.ts') ? name.replace(/js$/, 'ts') : name, context) });`;
const script = (cwd: string, stop = false) => `import { runner } from ${JSON.stringify(new URL('../../src/index.ts', import.meta.url).href)};
const ac = new AbortController();
const run = runner('opencode').run({ cwd: ${JSON.stringify(cwd)}, model: 'fake/m', prompt: 'go', gate: () => ({ decision: 'allow' }), signal: ac.signal });
for await (const e of run) if (e.type === 'tool_call') setTimeout(() => { run.send('server restarted while you were working'); if (${stop}) setTimeout(() => ac.abort(), 500); }, 500);`; // its words are those that get the second command
/** The sessions OpenCode holds to be interrupted. */
const interrupted = () => { const db = new DatabaseSync(join(home, 'data/opencode/opencode.db'), { readOnly: true, timeout: 5000 }); try { return db.prepare('select id from session_v2 where time_suspended is not null').all().length; } finally { db.close(); } };
const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); }); });
const start = (command: string, args: string[], cwd: string) => { const child = spawn(command, args, { cwd, env: env(), stdio: 'ignore', detached: true }); started.push(child); return child; };

beforeAll(async () => {
  // It calls a command that lasts, and once told to go on, one that leaves a file.
  model = createServer((req, res) => {
    let body = '';
    req.on('data', (part) => { body += part; }).on('end', () => {
      const again = body.includes('server restarted while you were working');
      requests.push(again ? 'again' : 'first');
      const { messages = [] } = JSON.parse(body || '{}') as { messages?: { role: string }[] };
      const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      const call = { index: 0, id: `call_${requests.length}`, type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: again ? 'touch ungated.txt' : 'touch gated.txt; sleep 60' }) } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${messages.at(-1)?.role === 'tool' && again ? chunk({ role: 'assistant', content: 'done' }) + chunk({}, 'stop') : chunk({ role: 'assistant', tool_calls: [call] }) + chunk({}, 'tool_calls')}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => { model.listen(0, '127.0.0.1', resolve); });
  mkdirSync(join(home, 'config/opencode'), { recursive: true });
  writeFileSync(join(home, 'config/opencode/opencode.json'), JSON.stringify({
    model: 'fake/m',
    providers: { fake: { package: '@ai-sdk/openai-compatible', settings: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'none' }, models: { m: {} } } },
  }));
});
afterAll(() => {
  for (const child of started) { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* it has ended */ } }
  model.close();
});

describe('a session whose app was killed', { timeout: 90_000 }, () => {
  it('is not gone on with by OpenCode\'s own server, where no gate is asked, nor is one that was stopped: also with a message that waits', async () => {
    const cwd = folder(); const other = folder();
    const stopped = start(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(sources), '--input-type=module', '-e', script(other, true)], other);
    await new Promise((resolve) => { stopped.on('exit', resolve); }); expect(existsSync(join(other, 'gated.txt'))).toBe(true);
    const app = start(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(sources), '--input-type=module', '-e', script(cwd)], cwd);
    await until(() => existsSync(join(cwd, 'gated.txt')), 30_000);
    await new Promise((resolve) => setTimeout(resolve, 1500)); // the message is there
    expect(readdirSync(tmp).some((name) => name.startsWith('yoke-opencode-'))).toBe(true);
    app.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const before = requests.length;
    expect(readdirSync(tmp).filter((name) => name.startsWith('yoke-opencode-'))).toEqual([]); // nor is a file left
    expect(interrupted()).toBe(1);
    // A port of its own: whoever runs this may have OpenCode's server running.
    execFileSync('opencode', ['service', 'set', 'port', String(await freePort())], { cwd, env: env() });
    start('opencode', ['serve', '--service'], cwd);
    await until(() => interrupted() === 0, 40_000); // it has tried
    await new Promise((resolve) => setTimeout(resolve, 2000));
    for (const at of [cwd, other]) expect(existsSync(join(at, 'ungated.txt'))).toBe(false);
    expect(requests.slice(before)).toEqual([]);
  });
});
