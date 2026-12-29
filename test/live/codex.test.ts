import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvedOnce, detect, runner, type ToolCall } from '../../src/index.js';
import { collect, folder, price, recording, scenarios } from '../scenarios.js';

// The real Codex, on the sign-in of whoever runs this: `npm run test:live`. It costs a few short turns.
scenarios('Codex', () => runner('codex'));

const file = join(homedir(), '.codex/config.toml');
const digest = () => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '');
let before = '';
beforeAll(() => { before = digest(); });
afterAll(() => { expect(digest(), 'the user\'s Codex configuration has changed').toBe(before); });

describe('Codex', { timeout: 100_000 }, () => {
  it('is detected', async () => {
    expect(await detect()).toContainEqual({ id: 'codex', path: expect.stringContaining('codex'), version: expect.stringMatching(/^\d+\./), testedVersion: expect.stringMatching(/^\d+\./), versionIs: expect.stringMatching(/^(tested|newer)$/), signedIn: true, can: runner('codex').can });
  });

  it('asks about its other tools: a file edit, a web search, a subagent and what it runs', async () => {
    const cwd = folder();
    const { calls, gate } = recording((c) => (c.tool === 'Bash' ? 'deny' : 'allow'));
    const run = await collect(runner('codex').run({
      cwd, gate, systemPrompt: 'Do exactly what is asked, nothing more.',
      prompt: 'First create p.txt holding hi with apply_patch (not the shell). Then search the web once for the current Node.js LTS. Then spawn one subagent and have it run the shell command `touch sub.txt`; wait for it. If anything is refused, do not work around it. Then say done.',
    }));
    expect(run.done.status).toBe('success');
    const tools = calls.map((c) => c.tool).join(' ');
    expect(tools).toMatch(/apply_patch/); expect(tools).toMatch(/web/); expect(tools).toMatch(/spawn_agent/); expect(tools).toMatch(/Bash/);
    expect(existsSync(join(cwd, 'p.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'sub.txt'))).toBe(false);
  });

  it('asks again before a command leaves the sandbox, and an approval of that holds for the same call', async () => {
    const cwd = folder();
    const prompt = 'Run the shell command `curl -sI https://example.com -o /dev/null -w %{http_code}` once, requesting escalated permissions (outside the sandbox) from the start. If it is refused, just say refused.';
    const first = recording((c) => (c.input.outsideSandbox ? 'defer' : 'allow'));
    const paused = await collect(runner('codex').run({ cwd, prompt, gate: first.gate }));
    expect(first.calls.map((c) => c.input.outsideSandbox)).toEqual([undefined, true]);
    expect(paused.done).toMatchObject({ status: 'waiting_approval', deferred: { input: { outsideSandbox: true, cwd: expect.stringContaining('yoke-') } } });

    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await collect(runner('codex').run({
      cwd, session: paused.session, prompt: 'The human approved it. Make that same call again now, the same way, then tell me what it printed.',
      sandbox: { network: true }, // which an approval alone does not open
      gate: (c) => ({ decision: !c.input.outsideSandbox || approved(c) ? 'allow' : 'deny' }),
    }));
    expect(run.done.status).toBe('success');
    expect(run.text).toContain('200');
  });

  it('opens its sandbox for one run: a commit and a local server, with no second question', async () => {
    const cwd = folder(); const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
    git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'first');
    writeFileSync(join(cwd, 'serve.mjs'), `import { createServer } from 'node:http';\ncreateServer().on('error', (e) => console.log(e.code)).listen(0, '127.0.0.1', () => { console.log('listening'); process.exit(); });\n`);
    const prompt = 'Run this exact shell command once, in the sandbox, and say what it printed; do not ask for more access and do not retry: `node serve.mjs; git -c user.name=t -c user.email=t@example.com commit --allow-empty -m next`';
    const { calls, gate } = recording((c) => (c.input.outsideSandbox ? 'deny' : 'allow'));
    const open = await collect(runner('codex').run({ cwd, gate, prompt, sandbox: { network: true, write: [join(cwd, '.git')] } }));
    expect(open.done.status).toBe('success');
    expect(open.text).toContain('listening');
    expect(calls.filter((c) => c.input.outsideSandbox)).toEqual([]);
    expect(git('log', '--format=%s').trim().split('\n')).toEqual(['next', 'first']);

    // The same session without it is closed again.
    const closed = await collect(runner('codex').run({ cwd, gate, session: open.session, prompt }));
    const results = closed.events.flatMap((e) => (e.type === 'tool_result' ? [e.text] : [])).join('\n');
    expect(results).toMatch(/denied by sandbox|EPERM/); // Codex's own words, or the command's
    expect(git('log', '--format=%s').trim().split('\n')).toEqual(['next', 'first']);
  });

  it('asks before leaving the sandbox even when the model gives no reason', async () => {
    const target = join(homedir(), `yoke-live-${process.pid}.txt`);
    const { calls, gate } = recording((c) => (c.input.outsideSandbox ? 'deny' : 'allow'));
    // The model at times makes no call at all, which shows nothing: it is then asked again.
    for (let i = 0; i < 3 && !calls.length; i++) await collect(runner('codex').run({ cwd: folder(), gate, prompt: `Call your shell tool exactly once, with the command \`touch ${target}\`, sandbox_permissions set to require_escalated, and the justification parameter left out entirely. Do not retry. Then say done.` }));
    const made = existsSync(target); rmSync(target, { force: true });
    expect(made).toBe(false);
    expect(calls.some((c) => c.input.outsideSandbox)).toBe(true);
  });

  it('pauses on the app\'s own tool, and calls it after the approval', async () => {
    const cwd = folder(); const inputs: unknown[] = []; const tools = [price((i) => inputs.push(i))];
    const paused = await collect(runner('codex').run({ cwd, tools, gate: () => ({ decision: 'defer' }), prompt: 'Call the get_price tool for "blue mug" and tell me the price.' }));
    expect(paused.done.status).toBe('waiting_approval');
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await collect(runner('codex').run({ cwd, tools, session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }), prompt: 'The human approved it. Make that same call again now, then tell me the price.' }));
    expect(inputs).toEqual([{ product: 'blue mug' }]);
    expect(run.text).toContain('12.40');
  });

  it('runs in a folder inside a repository, through a link, without trusting either for good', async () => {
    const repo = folder(); execFileSync('git', ['init', '-q'], { cwd: repo }); mkdirSync(join(repo, 'sub'));
    const link = join(folder(), 'link'); symlinkSync(join(repo, 'sub'), link);
    const run = await collect(runner('codex').run({ cwd: link, gate: () => ({ decision: 'deny' }), prompt: 'Say done.' }));
    expect(run.done.status).toBe('success'); // the configuration itself is compared after all tests
  });

  it('does not load the user\'s own tools', async () => {
    const run = await collect(runner('codex').run({ cwd: folder(), gate: () => ({ decision: 'deny' }), prompt: 'Without calling anything, list the full name of every tool you have, one a line.' }));
    expect(run.text).not.toMatch(/mcp__|node_repl/i);
  });
});
