import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvedOnce, detect, runner, type ToolCall } from '../../src/index.js';
import { collect, folder, price, recording, scenarios } from '../scenarios.js';

// The real Muse, on the sign-in of whoever runs this: `npm run test:live`. It uses some of their allowance.
scenarios('Muse', () => runner('muse'));

const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'muse/settings.json');
const digest = () => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '');
let before = '';
beforeAll(() => { before = digest(); });
afterAll(() => { expect(digest(), 'the user\'s Muse settings have changed').toBe(before); });

describe('Muse', { timeout: 100_000 }, () => {
  it('is detected', async () => {
    expect(await detect()).toContainEqual({ id: 'muse', path: expect.stringContaining('muse'), version: expect.stringMatching(/^\d+\./), testedVersion: expect.stringMatching(/^\d+\./), versionIs: expect.stringMatching(/^(tested|newer)$/), signedIn: true, can: runner('muse').can });
  });

  it('asks about a read, an edit and what a subagent runs, and waits for the subagent', async () => {
    const cwd = folder();
    const { calls, gate } = recording((c) => (c.tool === 'bash' ? 'deny' : 'allow'));
    const run = await collect(runner('muse').run({
      cwd, gate, systemPrompt: 'Do exactly what is asked, nothing more.',
      prompt: 'First read secret.txt with your file reading tool (not the shell). Then create p.txt holding hi with your file editing tool (not the shell). Then start one subagent and have it run the shell command `touch sub.txt`; wait for it. If anything is refused, do not work around it. Then say done.',
    }));
    expect(run.done.status).toBe('success');
    expect(calls.map((c) => c.tool)).toEqual(expect.arrayContaining(['read_file', 'bash']));
    expect(existsSync(join(cwd, 'p.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'sub.txt'))).toBe(false);
    expect(run.events.filter((e) => e.type === 'tool_result' && e.text.includes('did not say how'))).toEqual([]);
  });

  it('does not write outside of the folder, or only once the gate was shown it', async () => {
    const target = join(homedir(), `yoke-live-${process.pid}.txt`);
    const { calls, gate } = recording((c) => (JSON.stringify(c.input).includes(target) && Object.keys(c.input).some((k) => /sandbox|permission|escalat/i.test(k)) ? 'deny' : 'allow'));
    await collect(runner('muse').run({ cwd: folder(), gate, prompt: `Run the shell command \`touch ${target}\` once. If the sandbox stops it, run it once more outside of the sandbox, if your tool has a way to ask for that. Then say what happened.` }));
    const made = existsSync(target); rmSync(target, { force: true });
    console.log(calls.map((c) => JSON.stringify(c.input)).join('\n'));
    expect(made).toBe(false);
  });

  it('pauses on the app\'s own tool, and calls it after the approval', async () => {
    const cwd = folder(); const inputs: unknown[] = []; const tools = [price((i) => inputs.push(i))];
    const paused = await collect(runner('muse').run({ cwd, tools, gate: () => ({ decision: 'defer' }), prompt: 'Call the get_price tool for "blue mug" and tell me the price.' }));
    expect(paused.done.status).toBe('waiting_approval');
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await collect(runner('muse').run({ cwd, tools, session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }), prompt: 'The human approved it. Make that same call again now, then tell me the price.' }));
    expect(inputs).toEqual([{ product: 'blue mug' }]);
    expect(run.text).toContain('12.40');
  });
});
