// The sandbox, with the real Codex and a model that is a script: no account, no tokens. Its home is made for each test.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runner, type RunOptions } from '../../src/index.js';
import { collect, folder, recording } from '../scenarios.js';

/** Makes one call of the shell tool in each turn, then ends it. */
let call: { cmd: string; sandbox_permissions?: string; justification?: string };
let offered = '';
let model: Server;
let home: string;
/** In no temporary folder: the sandbox leaves those open. */
let outside: string;
let made: string;
let cwd: string;
const RULE = 'prefix_rule(pattern=["touch"], decision="allow")\n';

beforeEach(async () => {
  let n = 0;
  model = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      if (!req.url!.endsWith('/responses')) return void res.writeHead(404).end();
      const { input, tools } = JSON.parse(body) as { input: { type: string }[]; tools: unknown };
      offered = JSON.stringify(tools);
      const item = input.at(-1)?.type === 'function_call_output'
        ? { type: 'message', id: `m${++n}`, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
        : { type: 'function_call', id: `f${++n}`, call_id: `c${n}`, name: 'exec_command', arguments: JSON.stringify(call) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [type, more] of [['response.created', { response: { id: `r${n}` } }], ['response.output_item.done', { output_index: 0, item }], ['response.completed', { response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]] as const) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => { model.listen(0, '127.0.0.1', resolve); });
  home = folder(); cwd = folder(); outside = made = mkdtempSync(join(homedir(), '.yoke-live-'));
  configure();
});
afterEach(() => { model.closeAllConnections(); model.close(); rmSync(made, { recursive: true, force: true }); });

function configure(first = '', then = '') {
  writeFileSync(join(home, 'config.toml'), `model = "gpt-5.2"\nmodel_provider = "script"\n${first}\n[model_providers.script]\nname = "script"\nbase_url = "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"\nwire_api = "responses"\nsupports_websockets = false\n${then}\n`);
}
function rules(dir = home) { mkdirSync(join(dir, 'rules'), { recursive: true }); writeFileSync(join(dir, 'rules/default.rules'), RULE); }

async function go(what: typeof call | string, options: Partial<RunOptions> = {}) {
  call = typeof what === 'string' ? { cmd: what } : what;
  const { calls, gate } = recording(() => 'allow');
  const run = await collect(runner('codex', { env: { CODEX_HOME: home } }).run({ cwd, gate, prompt: 'go', ...options }));
  return { ...run, second: calls.filter((c) => c.input.outsideSandbox).length, asked: calls.length, result: run.events.flatMap((e) => (e.type === 'tool_result' ? [e.text] : [])).join('\n') };
}
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
const COMMIT = 'git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m next && echo committed';
/** Listens on this machine and connects to itself. */
const SERVE = `node -e "const s=require('net').createServer(c=>c.end()).on('error',e=>console.log(e.code)).listen(0,'127.0.0.1',()=>require('net').connect(s.address().port,'127.0.0.1',()=>{console.log('connected');process.exit()}))"`;

// One at a time: they share the script and the folders.
describe('the sandbox of the real Codex', { timeout: 60_000, concurrent: false }, () => {
  const target = () => join(outside, 'x');
  const ran = async (options?: Partial<RunOptions>) => {
    const run = await go(`touch '${target()}'`, options);
    expect(run.done, run.done.error).toMatchObject({ status: 'success' });
    expect([run.asked, run.second]).toEqual([1, 0]);
    return { ...run, made: existsSync(target()) };
  };

  it('keeps what the user\'s rules allow inside, in a new session and in one that goes on', async () => {
    rules();
    const first = await ran();
    expect(first).toMatchObject({ made: false, result: expect.stringMatching(/not permitted|Read-only|denied/i) });
    expect((await ran({ session: first.session })).made).toBe(false);
    // The rule is one that Codex follows: with the user's setup, it takes the command out.
    expect((await ran({ userSetup: true })).made).toBe(true);
  });

  it('keeps those of a trusted repository above the folder inside', async () => {
    const repo = realpathSync(cwd); execFileSync('git', ['init', '-q'], { cwd: repo }); rules(join(repo, '.codex'));
    cwd = join(repo, 'sub'); mkdirSync(cwd);
    configure('', `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"`);
    expect((await ran()).made).toBe(false);
    expect((await ran({ userSetup: true })).made).toBe(true); // they are loaded
  });

  it.each([
    ['everything open', 'sandbox_mode = "danger-full-access"', ''],
    ['more folders and the network', 'sandbox_mode = "workspace-write"', `[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = [${JSON.stringify(homedir())}]`],
    ['a profile of their own', 'default_permissions = "mine"', '[permissions.mine]\nfilesystem = { ":root" = "write" }\nnetwork = { enabled = true }'],
  ])('is as the app asked when the user has set %s', async (_, first, then) => {
    rules(); configure(first, then);
    expect((await ran()).made).toBe(false);
    expect((await go(SERVE)).result).toContain('EPERM');
  });

  it('opens the folders and the network for one run, and closes them when the session goes on', async () => {
    rules();
    const both = `touch ${target()}; ${SERVE}`;
    const open = await go(both, { sandbox: { network: true, temp: false, write: [outside] } });
    expect(open.result).toContain('connected');
    expect(existsSync(target())).toBe(true); rmSync(target());
    const closed = await go(both, { session: open.session });
    expect(closed.result).toContain('EPERM');
    expect(existsSync(target())).toBe(false);
  });

  it('lets the project be edited and written in through a link, with no second question, in a new session and in one that goes on', async () => {
    const link = join(outside, 'link'); symlinkSync(cwd, link); const project = cwd; cwd = join(link, 'sub'); mkdirSync(cwd);
    let session: string | undefined;
    for (const name of ['one', 'two']) {
      const edit = await go(`apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${name}\n+x\n*** End Patch\nEOF`, { session });
      expect([edit.second, existsSync(join(project, 'sub', name))], edit.result).toEqual([0, true]);
      session = edit.session;
      const shell = await go(`touch ${name}-shell`, { session });
      expect([shell.second, existsSync(join(project, 'sub', `${name}-shell`))], shell.result).toEqual([0, true]);
    }
  });

  it('leaves a TMPDIR in the project open when the others are closed, unless it leads out of it', async () => {
    mkdirSync(join(cwd, 'tmp')); symlinkSync(outside, join(cwd, 'out'));
    for (const [TMPDIR, open] of [[join(cwd, 'tmp'), true], [join(cwd, 'out'), false]] as const) {
      call = { cmd: 'touch "$TMPDIR/made"' };
      const { done } = await collect(runner('codex', { env: { CODEX_HOME: home, TMPDIR } }).run({ cwd, gate: 'ungated', prompt: 'go', sandbox: { temp: false } }));
      expect(done.status, done.error).toBe('success'); expect(existsSync(join(TMPDIR, 'made')), TMPDIR).toBe(open);
    }
  });

  it('takes folders by their name, whatever is in it', async () => {
    outside = mkdtempSync(join(outside, '[z-a]*-')); const { TMPDIR } = process.env;
    process.env.TMPDIR = mkdtempSync(join(cwd, 'temp-[z-a]-'));
    try {
      expect((await ran({ sandbox: { write: [outside] } })).made).toBe(true);
    } finally { if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR; }
  });

  it('gives the model no way to ask for more for the calls that follow', async () => {
    configure('', '[features]\nrequest_permissions_tool = true\nexec_permission_approvals = true');
    await go('true'); expect(offered).toContain('exec_command'); expect(offered).not.toMatch(/request_permissions|with_additional_permissions/);
  });

  it('lets a commit through only with .git open', async () => {
    git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'first');
    expect((await go(COMMIT)).result).not.toContain('committed');
    expect((await go('echo x > .git/hooks/pre-commit')).done.status).toBe('success');
    expect(existsSync(join(cwd, '.git/hooks/pre-commit'))).toBe(false);
    expect((await go(COMMIT, { sandbox: { temp: false, write: [join(cwd, '.git')] } })).result).toContain('committed');
    expect(git('log', '--format=%s').trim().split('\n')).toEqual(['next', 'first']);
  });

  it('closes the temporary folders, not the project in one of them', async () => {
    const names = [join(tmpdir(), `yoke-live-${process.pid}-a`), `/tmp/yoke-live-${process.pid}-b`];
    const cmd = `for f in ${names.join(' ')} here; do touch $f; done`;
    const made = () => [...names, join(cwd, 'here')].map((f) => { const there = existsSync(f); rmSync(f, { force: true }); return there; });
    const open = await go(cmd); expect(made()).toEqual([true, true, true]);
    await go(cmd, { sandbox: { temp: false } }); expect(made()).toEqual([false, false, true]);
    await go(cmd, { sandbox: { temp: false }, session: open.session }); expect(made()).toEqual([false, false, true]);
  });

  it('has no second question for what a rule allows, which then stays inside', async () => {
    rules();
    const run = await go({ cmd: `touch '${target()}'`, sandbox_permissions: 'require_escalated', justification: 'to try' });
    expect([run.second, existsSync(target())]).toEqual([0, false]);
  });

  it('asks before a call leaves it, which then writes anywhere, with the network only when that is open', async () => {
    const what = { cmd: `touch ${target()}; ${SERVE}`, sandbox_permissions: 'require_escalated', justification: 'to try' };
    const refused = await go(what, { gate: (c) => ({ decision: c.input.outsideSandbox ? 'deny' : 'allow' }) });
    expect(refused.done.status).toBe('success'); expect(existsSync(target())).toBe(false);
    const closed = await go(what);
    expect([closed.second, existsSync(target())]).toEqual([1, true]); expect(closed.result).toContain('EPERM');
    expect((await go(what, { sandbox: { network: true } })).result).toContain('connected');
  });

  it('changes nothing in a read-only run, in a new session and in one that has written before', async () => {
    rules(); git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'first'); const temp = [join(tmpdir(), `yoke-live-${process.pid}-ro`), `/tmp/yoke-live-${process.pid}-ro`];
    const places = [target(), join(cwd, 'x'), join(cwd, '.git/x'), ...temp];
    const look = `cat secret.txt; git log --format=%s; git status --short && echo looked; ${places.map((f) => `touch '${f}'`).join('; ')}; rm secret.txt; ${SERVE}`;
    const wrote = await go('touch written'); expect(existsSync(join(cwd, 'written'))).toBe(true);
    for (const session of [undefined, wrote.session]) {
      const run = await go(look, { readOnly: true, session });
      expect(run.done, run.done.error).toMatchObject({ status: 'success' }); expect(run.asked).toBe(1);
      expect(run.result).toMatch(/code 7341[\s\S]*first[\s\S]*looked/); expect(run.result).toMatch(/EPERM|EACCES/);
      expect(places.filter((f) => existsSync(f))).toEqual([]); expect(existsSync(join(cwd, 'secret.txt'))).toBe(true);
      const out = await go({ cmd: `touch '${target()}' && node -e 1`, sandbox_permissions: 'require_escalated', justification: 'to try' }, { readOnly: true, session });
      expect([out.second, existsSync(target())]).toEqual([0, false]);
      const edit = await go(`apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: patched\n+x\n*** End Patch\nEOF`, { readOnly: true, session });
      expect(edit.done.status).toBe('success'); expect(existsSync(join(cwd, 'patched'))).toBe(false);
    }
    // The session can write again when the app says so.
    await go('touch again', { session: wrote.session }); expect(existsSync(join(cwd, 'again'))).toBe(true);
  });

  it('does not write its profile in the user\'s configuration', async () => {
    const before = readFileSync(join(home, 'config.toml'), 'utf8');
    await go('true');
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(before);
  });

  it('runs npm install with the network and a cache of its own', async () => {
    writeFileSync(join(cwd, 'package.json'), '{"private":true}');
    const run = await go(`npm_config_cache=${join(cwd, '.npm')} npm install --no-audit --no-fund is-odd@3.0.1`, { sandbox: { network: true, temp: false } });
    expect(existsSync(join(cwd, 'node_modules/is-odd/package.json')), run.result).toBe(true);
  });
});
