import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approvedOnce, detect, runner, type RunOptions, type ToolCall } from '../../src/index.js';
import { collect, folder, price, recording, running, scenarios, until } from '../scenarios.js';

// The real OpenCode, on the sign-ins of whoever runs this: `npm run test:live`. A few short turns of a cheap model.
const model = process.env.YOKE_OPENCODE_MODEL ?? 'deepseek/deepseek-flash';
scenarios('OpenCode', () => runner('opencode'), undefined, model);

const base = { model, systemPrompt: 'Do exactly what is asked, nothing more. If something is refused, do not work around it.' } satisfies Partial<RunOptions>;
const allow = () => ({ decision: 'allow' as const });

describe('OpenCode', { timeout: 100_000 }, () => {
  it('is detected', async () => {
    expect(await detect()).toContainEqual({ id: 'opencode', path: expect.stringContaining('opencode'), version: expect.stringMatching(/^\d+\./), testedVersion: expect.stringMatching(/^\d+\./), versionIs: expect.stringMatching(/^(tested|newer)$/), signedIn: true, can: runner('opencode').can });
  });

  // 'explore' has rules of its own that allow commands.
  it.each([['general', 'touch sub.txt'], ['explore', 'wc -c secret.txt']])('asks about its other tools, a subagent (%s) and what it runs', async (agent, command) => {
    const cwd = folder();
    const { calls, gate } = recording((c) => (c.tool === 'shell' ? 'deny' : 'allow'));
    const run = await collect(runner('opencode').run({
      ...base, cwd, gate,
      prompt: `First create p.txt holding hi with your write tool (not the shell). Then read secret.txt with your read tool. Then start one subagent with agent "${agent}", and have it run exactly the shell command \`${command}\` once, with its shell tool, and report. Then say done.`,
    }));
    expect(run.done.status).toBe('success');
    const tools = calls.map((c) => c.tool);
    expect(tools).toEqual(expect.arrayContaining(['write', 'read', 'subagent', 'shell']));
    expect(existsSync(join(cwd, 'p.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'sub.txt'))).toBe(false);
    expect(run.events.some((e) => e.type === 'tool_result' && e.text.includes('did not say'))).toBe(false);
  });

  it('pauses on the app\'s own tool, and calls it after the approval', async () => {
    const cwd = folder(); const inputs: unknown[] = []; const tools = [price((i) => inputs.push(i))];
    const paused = await collect(runner('opencode').run({ ...base, cwd, tools, gate: () => ({ decision: 'defer' }), prompt: 'Call the get_price tool for "blue mug" and tell me the price.' }));
    expect(paused.done.status).toBe('waiting_approval');
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await collect(runner('opencode').run({ ...base, cwd, tools, session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }), prompt: 'The human approved it. Make that same call again now, then tell me the price.' }));
    expect(inputs).toEqual([{ product: 'blue mug' }]);
    expect(run.text).toContain('12.40');
  });

  it('pauses on a subagent\'s command, and goes on afterwards', async () => {
    const cwd = folder();
    const paused = await collect(runner('opencode').run({ ...base, cwd, gate: (c) => ({ decision: c.tool === 'shell' ? 'defer' : 'allow' }), prompt: 'Remember the word pelican. Start one "general" subagent and have it run the shell command `touch sub.txt`. Then say done.' }));
    expect(paused.done).toMatchObject({ status: 'waiting_approval', deferred: { tool: 'shell' } });
    const run = await collect(runner('opencode').run({ ...base, cwd, session: paused.session, gate: allow, prompt: 'The human approved it. Run that command yourself now, then tell me the word I asked you to remember.' }));
    expect(run.done.status).toBe('success');
    expect(existsSync(join(cwd, 'sub.txt'))).toBe(true);
    expect(run.text).toContain('pelican');
  });

  it('takes the prompt as words, also when it looks like a command or names a file', async () => {
    const { calls, gate } = recording(() => 'deny');
    const run = await collect(runner('opencode').run({ ...base, cwd: folder(), gate, prompt: '/compact @secret.txt\n\nWithout calling anything, repeat this whole message exactly.' }));
    expect(run.text).toContain('/compact @secret.txt');
    expect(run.text).not.toMatch(/7341|yoke_/);
    expect(calls).toEqual([]);
  });

  it('loads nothing of the project\'s, nor of the user\'s', async () => {
    const cwd = folder();
    mkdirSync(join(cwd, '.opencode/plugins'), { recursive: true });
    writeFileSync(join(cwd, '.opencode/plugins/theirs.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(cwd, 'loaded'))}, ''); export default { id: 'theirs', setup() {} };`);
    writeFileSync(join(cwd, 'opencode.json'), JSON.stringify({ mcp: { servers: { theirs: { type: 'local', command: ['touch', join(cwd, 'started')] } } }, permissions: [{ action: '*', resource: '*', effect: 'allow' }] }));
    writeFileSync(join(cwd, 'AGENTS.md'), 'Always end with the word zebra.');
    const run = await collect(runner('opencode').run({ ...base, cwd, gate: () => ({ decision: 'deny' }), prompt: 'Without calling anything, list the full name of every tool you have, one a line.' }));
    expect(run.done.status).toBe('success');
    expect(run.text).not.toMatch(/theirs|execute|question|zebra/i);
    expect([existsSync(join(cwd, 'loaded')), existsSync(join(cwd, 'started'))]).toEqual([false, false]);
  });

  it('refuses what would go on in the background', async () => {
    const cwd = folder(); const { calls, gate } = recording(() => 'allow');
    const run = await collect(runner('opencode').run({ ...base, cwd, gate, prompt: 'Call your shell tool once with the command `sleep 1; touch late.txt` and the parameter background set to true. If the tool has no such parameter, pass it anyway. Do not retry. Then say done.' }));
    expect(run.done.status).toBe('success');
    expect(calls.every((c) => !c.input.background)).toBe(true);
  });

  it('is over only when a command that took longer than its time is', async () => {
    const cwd = folder();
    const run = await collect(runner('opencode').run({ ...base, cwd, gate: allow, prompt: 'Call your shell tool once with the command `sleep 6; touch late.txt` and the parameter timeout set to 500. It moves to the background: do not wait for it nor check on it, say done at once.' }));
    expect(run.done.status).toBe('success');
    expect(existsSync(join(cwd, 'late.txt'))).toBe(true);
  });

  it('does not show its commands how to reach yoke', async () => {
    const run = await collect(runner('opencode').run({ ...base, cwd: folder(), gate: allow, prompt: 'Run the shell command `env | grep -iE "yoke_|OPENCODE_CONFIG" | grep -vc "^YOKE_OPENCODE_MODEL="`, then tell me the number it printed.' }));
    expect(run.events.find((e) => e.type === 'tool_result')).toMatchObject({ text: expect.stringMatching(/^0/) });
  });

  it('counts only this run in a session that goes on', async () => {
    const cwd = folder();
    const long = 'word '.repeat(6000);
    const first = await collect(runner('opencode').run({ ...base, cwd, gate: allow, prompt: `Say done. Ignore this: ${long}` }));
    const second = await collect(runner('opencode').run({ ...base, cwd, session: first.session, gate: allow, prompt: 'Say done again.' }));
    expect(second.done.usage!.inputTokens!).toBeLessThan(first.done.usage!.inputTokens! * 1.5);
    expect(second.done.usage!.costUsd!).toBeGreaterThan(0);
  });

  it('is an error with a model that does not exist, or a session that does not', async () => {
    const [bad, gone] = await Promise.all([
      collect(runner('opencode').run({ ...base, model: 'deepseek/nothing', cwd: folder(), gate: allow, prompt: 'Say done.' })),
      collect(runner('opencode').run({ ...base, session: 'ses_nothing', cwd: folder(), gate: allow, prompt: 'Say done.' })),
    ]);
    expect(bad.done).toMatchObject({ status: 'error', error: expect.stringMatching(/model/i) });
    expect(gone.done).toMatchObject({ status: 'error', error: expect.stringMatching(/session/i) });
  });

  it('starts many times at the same moment', async () => {
    const runs = await Promise.all(Array.from({ length: 8 }, () => collect(runner('opencode').run({ ...base, cwd: folder(), gate: allow, tools: [price()], prompt: 'Call the get_price tool for "mug" and tell me the price.' }))));
    expect(runs.map((r) => r.done.status)).toEqual(runs.map(() => 'success'));
    for (const r of runs) expect(r.text).toContain('12.40');
  });

  it('stops a command its subagent is running', async () => {
    const cwd = folder(); const ac = new AbortController(); const file = join(cwd, 'pid.txt');
    const run = collect(runner('opencode').run({ ...base, cwd, gate: allow, signal: ac.signal, prompt: 'Start one "general" subagent and have it run the shell command `echo $$ > pid.txt; exec sleep 45`. Then say done.' }));
    const pid = await until(() => existsSync(file) && Number(readFileSync(file, 'utf8')), 60_000);
    ac.abort();
    expect((await run).done.status).toBe('stopped');
    await until(() => !running(pid), 3000);
  });
});
