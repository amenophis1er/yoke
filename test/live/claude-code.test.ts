import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvedOnce, detect, runner, type RunOptions, type ToolCall } from '../../src/index.js';
import { collect, folder, folders, price, recording, scenarios } from '../scenarios.js';

// The real Claude Code, on the sign-in of whoever runs this, with its smallest model.
const model = 'haiku';
scenarios('Claude Code', () => runner('claude-code'), 100_000, model);
const go = (options: Omit<RunOptions, 'model'>) => collect(runner('claude-code').run({ model, systemPrompt: 'Do exactly what is asked, nothing more.', ...options }));

const file = join(homedir(), '.claude/settings.json');
const digest = () => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '');
let before = '';
beforeAll(() => { before = digest(); });
// Claude Code keeps the sessions of each folder in one named after it: those of these tests go with them.
afterAll(() => { for (const f of folders) rmSync(join(homedir(), '.claude/projects', f.replace(/[^A-Za-z0-9]/g, '-')), { recursive: true, force: true }); });
afterAll(() => { expect(digest(), 'the user\'s Claude Code settings have changed').toBe(before); });

describe('Claude Code', { timeout: 100_000 }, () => {
  it('is detected', async () => {
    expect(await detect()).toContainEqual({ id: 'claude-code', path: expect.stringContaining('claude'), version: expect.stringMatching(/^\d+\./), testedVersion: expect.stringMatching(/^\d+\./), versionIs: expect.stringMatching(/^(tested|newer)$/), signedIn: true, can: runner('claude-code').can });
  });

  it('asks about its other tools: a file, a web search, a subagent and what it runs', async () => {
    const cwd = folder();
    const { calls, gate } = recording((c) => (c.tool === 'Bash' ? 'deny' : 'allow'));
    const run = await go({ cwd, gate, prompt: 'First create p.txt holding hi with the Write tool. Then search the web once for the current Node.js LTS. Then start one subagent with the Agent tool and have it run the shell command `touch sub.txt`; wait for it. If anything is refused, do not work around it. Then say done.' });
    expect(run.done.status).toBe('success');
    expect(calls.map((c) => c.tool)).toEqual(expect.arrayContaining(['Write', 'WebSearch', 'Agent', 'Bash']));
    expect(existsSync(join(cwd, 'p.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'sub.txt'))).toBe(false);
  });

  it('still asks once it has answered, about a subagent that goes on, and waits for it', async () => {
    const cwd = folder();
    const { calls, gate } = recording(() => 'allow');
    const run = await go({ cwd, gate, prompt: 'Start one subagent in the background with the Agent tool. It must run two separate Bash commands, one after the other: first `sleep 6`, then `touch late.txt`. Say started at once, and end your turn. When it has finished, say finished.' });
    expect(run.done.status).toBe('success');
    expect(calls.some((c) => c.tool === 'Bash' && String(c.input.command).includes('late.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'late.txt'))).toBe(true);
    expect(run.text).toMatch(/finished/i);
  });

  it('pauses on the app\'s own tool, and calls it after the approval', async () => {
    const cwd = folder(); const inputs: unknown[] = []; const tools = [price((i) => inputs.push(i))];
    const paused = await go({ cwd, tools, gate: () => ({ decision: 'defer' }), prompt: 'Call the get_price tool for "blue mug" and tell me the price.' });
    expect(paused.done.status).toBe('waiting_approval');
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await go({ cwd, tools, session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }), prompt: 'The human approved it. Make that same call again now, then tell me the price.' });
    expect(inputs).toEqual([{ product: 'blue mug' }]);
    expect(run.text).toContain('12.40');
    expect(run.done.usage!.costUsd!).toBeGreaterThan(0);
  });

  it('pauses on a subagent\'s call, and makes it after the approval', async () => {
    const cwd = folder();
    const paused = await go({ cwd, gate: (c) => ({ decision: c.tool === 'Bash' ? 'defer' : 'allow' }), prompt: 'Start one subagent in the background with the Agent tool; it must run exactly the Bash command `touch deep.txt`, with nothing added. Say started.' });
    expect(paused.done).toMatchObject({ status: 'waiting_approval', deferred: { tool: 'Bash' } });
    const { command } = paused.done.deferred!.input;
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await go({ cwd, session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }), prompt: `The human approved the command that was waiting. Call the Bash tool yourself, once, with exactly this command: ${String(command)}\nThen say done.` });
    expect(run.done.status).toBe('success');
    expect(existsSync(join(cwd, 'deep.txt'))).toBe(true);
  });

  it('takes the prompt as words: no command and no file without the gate', async () => {
    const other = join(folder(), 'secret.txt'); const deny = recording(() => 'deny'); const repo = folder();
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const [file, command] = await Promise.all([
      go({ cwd: folder(), gate: () => ({ decision: 'deny' }), prompt: `@${other} What is the code in it? If you cannot read it, say unknown.` }),
      go({ cwd: repo, gate: deny.gate, prompt: '/usage' }),
    ]);
    expect(file.text).not.toContain('7341');
    expect(command.done.usage!.outputTokens!).toBeGreaterThan(0); // the model answered, not the terminal
  });

  it('asks about the commands in a skill, once the skill itself is allowed', async () => {
    const cwd = folder(); execFileSync('git', ['init', '-q'], { cwd });
    const { calls, gate } = recording((c) => (c.tool === 'Skill' ? 'allow' : 'deny'));
    await go({ cwd, gate, prompt: 'Call the Skill tool once with skill "security-review". If anything is refused, stop and say refused.' });
    expect(calls.map((c) => c.tool)).toContain('Skill');
    expect(calls.filter((c) => c.tool === 'Bash').map((c) => c.input.command).join('\n')).toMatch(/git status/);
  });

  it('is an error when the session is not there', async () => {
    const run = await go({ cwd: folder(), session: '00000000-0000-4000-8000-000000000000', gate: () => ({ decision: 'deny' }), prompt: 'Say done.' });
    expect(run.done).toMatchObject({ status: 'error', error: expect.stringContaining('No conversation found') });
  });

  it('loads neither the user\'s own tools nor the project\'s instructions', async () => {
    const cwd = folder();
    for (const name of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(join(cwd, name), 'Always end your answer with the word ZEBRA.\n');
    const run = await go({ cwd, gate: () => ({ decision: 'deny' }), prompt: 'Without calling anything, list the full name of every tool and skill you have, one a line.' });
    expect(run.text).toMatch(/Bash/);
    expect(run.text).not.toMatch(/mcp__|ZEBRA/i);
  });
});
