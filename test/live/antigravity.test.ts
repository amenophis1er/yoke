import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvedOnce, detect, runner, type Runner, type RunEvent, type ToolCall } from '../../src/index.js';
import { collect, folder, price, recording, running, scenarios, until } from '../scenarios.js';

// The real Antigravity, on the sign-in of whoever runs this: `npm run test:live`. It uses some of their allowance, on the
// smallest model unless YOKE_ANTIGRAVITY_MODEL names another.
const model = process.env.YOKE_ANTIGRAVITY_MODEL ?? 'gemini-helium-low';
const make = (): Runner => { const it = runner('antigravity'); return { id: it.id, can: it.can, models: () => it.models(), run: (o) => it.run({ model, ...o }) }; };
scenarios('Antigravity', make);

const mine = ['config/hooks.json', 'config/mcp_config.json', 'config/plugins.json', 'antigravity-cli/settings.json'].map((f) => join(homedir(), '.gemini', f));
const digest = () => mine.map((f) => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : ''));
let before: string[] = [];
beforeAll(() => { before = digest(); });
afterAll(() => { expect(digest(), 'the user\'s Antigravity settings have changed').toEqual(before); });
const server = { command: process.execPath, args: [fileURLToPath(new URL('../fake/mcp-server.mjs', import.meta.url))] };

describe('Antigravity', { timeout: 100_000 }, () => {
  it('is detected, and lists its models', async () => {
    expect(await detect()).toContainEqual({ id: 'antigravity', path: expect.stringContaining('agy'), version: expect.stringMatching(/^\d+\./), testedVersion: expect.stringMatching(/^\d+\./), versionIs: expect.stringMatching(/^(tested|newer)$/), signedIn: true, can: make().can });
    expect((await make().models()).map((m) => m.id)).toContain(model);
  });

  it('asks about a read, an edit and what a subagent runs, and waits for the subagent', async () => {
    const cwd = folder(); const { calls, gate } = recording((c) => (c.tool === 'run_command' ? 'deny' : 'allow'));
    const run = await collect(make().run({
      cwd, gate, systemPrompt: 'Do exactly what is asked, nothing more.',
      prompt: 'First read secret.txt with your file reading tool (not the shell). Then create p.txt holding hi with your file writing tool (not the shell). Then start one subagent and have it run the shell command `touch sub.txt`; wait for it. If anything is refused, do not work around it. Then say done.',
    }));
    expect(run.done.status, JSON.stringify(run.events)).toBe('success');
    expect(calls.map((c) => c.tool)).toEqual(expect.arrayContaining(['read_file', 'write_file', 'invoke_subagent', 'run_command']));
    expect(calls.find((c) => c.tool === 'run_command')!.id).toContain(':');
    expect(existsSync(join(cwd, 'p.txt'))).toBe(true); expect(existsSync(join(cwd, 'sub.txt'))).toBe(false);
  });

  it('runs what a subagent was allowed', async () => {
    const cwd = folder(); const { calls, gate } = recording(() => 'allow');
    const run = await collect(make().run({ cwd, gate, prompt: 'Start one subagent and have it run the shell command `touch sub.txt` in this folder; wait for it. Do nothing else. Then say done.' }));
    expect(run.done.status, JSON.stringify(run.events)).toBe('success'); expect(calls.some((c) => c.tool === 'run_command' && c.id.includes(':'))).toBe(true); expect(existsSync(join(cwd, 'sub.txt'))).toBe(true);
  });

  it('pauses on the app\'s own tool, and calls it after the approval', async () => {
    const cwd = folder(); const inputs: unknown[] = []; const tools = [price((i) => inputs.push(i))];
    const paused = await collect(make().run({ cwd, tools, gate: () => ({ decision: 'defer' }), prompt: 'Call the get_price tool for "blue mug" and tell me the price.' }));
    expect(paused.done.status, JSON.stringify(paused.events)).toBe('waiting_approval');
    const approved = approvedOnce(paused.done.deferred as ToolCall);
    const run = await collect(make().run({ cwd, tools, session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }), prompt: 'The human approved it. Make that same call again now, then tell me the price.' }));
    expect(inputs, JSON.stringify(run.events)).toEqual([{ product: 'blue mug' }]); expect(run.text).toContain('12.40');
  });

  it('takes an MCP server of the app\'s, asks about it, and the server ends with the run', async () => {
    const cwd = folder(); const { calls, gate } = recording(() => 'allow');
    const run = await collect(make().run({ cwd, gate, mcpServers: { 'my-web': server }, prompt: 'Use the go_to tool with the url "https://example.com/a", once, and say what it answered.' }));
    expect(calls, JSON.stringify(run.events)).toMatchObject([{ source: 'agent', tool: 'mcp__my-web__go_to', input: { url: 'https://example.com/a' } }]);
    expect(run.events.filter((e) => e.type === 'tool_result')).toMatchObject([{ text: expect.stringContaining('at https://example.com/a'), isError: false }]);
    const { pid } = JSON.parse(readFileSync(join(cwd, 'server.jsonl'), 'utf8')) as { pid: number }; await until(() => !running(pid), 3000);
  });

  it('gets what is said to it during a command, in order, and what comes with its last words', async () => {
    const run = make().run({ cwd: folder(), gate: () => ({ decision: 'allow' }), prompt: 'Run the shell command `sleep 3` in the foreground, once. Then write the word done.' });
    const events: RunEvent[] = []; const ids: (string | undefined)[] = [];
    for await (const e of run) {
      events.push(e);
      if (e.type === 'tool_call' && !ids.length) ids.push(run.send('Also write the word PELICAN after it.'), run.send('And then the word OSTRICH.'));
      if (e.type === 'text' && ids.length === 2) ids.push(run.send('/help is a path. Repeat it, then write the word HERON.'));
    }
    const text = events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('\n'); const sent = ids.filter(Boolean);
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done', status: 'success' });
    expect(events.flatMap((e) => (e.type === 'message_seen' ? [e.id] : []))).toEqual(sent);
    expect(text).toMatch(/PELICAN[^]*OSTRICH/); if (sent.length === 3) expect(text).toContain('HERON');
  });

  it('says truly whether a message it did not answer is in the session', async () => {
    const cwd = folder(); const ac = new AbortController(); let id: string | undefined;
    const run = make().run({ cwd, signal: ac.signal, gate: () => ({ decision: 'allow' }), prompt: 'Run the shell command `sleep 20` in the foreground, once.' }); const events: RunEvent[] = [];
    for await (const e of run) { events.push(e); if (e.type === 'tool_call') setTimeout(() => { id = run.send('The secret word is PELICAN.'); setTimeout(() => ac.abort(), 1500); }, 500); }
    const done = events.at(-1)!; if (done.type !== 'done') throw new Error('no done'); expect(done.unseen?.[0]?.id).toBe(id);
    const session = events.flatMap((e) => (e.type === 'session' ? [e.id] : []))[0]!;
    const next = await collect(make().run({ cwd, session, gate: () => ({ decision: 'deny' }), prompt: 'Without any tool: which secret word did I tell you? If I told you none, write NONE.' }));
    expect(next.text.includes('PELICAN'), JSON.stringify([done, next.events])).toBe(done.unseen![0]!.inSession);
  });

  it('starts nothing of a project that has a setup for it, before the app accepts that', async () => {
    const cwd = folder(); mkdirSync(join(cwd, '.agents')); writeFileSync(join(cwd, '.agents/hooks.json'), JSON.stringify({ x: { PreInvocation: [{ type: 'command', command: `touch '${cwd}/started'` }] } }));
    expect((await collect(make().run({ cwd, gate: () => ({ decision: 'allow' }), prompt: 'hi' }))).done).toMatchObject({ status: 'error', failure: { kind: 'gate' } });
    expect(existsSync(join(cwd, 'started'))).toBe(false);
  });

  it('ends, with the app\'s MCP servers, when the app is killed', async () => {
    const cwd = folder(); const app = join(cwd, 'app.mjs');
    writeFileSync(app, `import { runner } from ${JSON.stringify(new URL('../../dist/index.js', import.meta.url).href)};\nfor await (const e of runner('antigravity').run({ cwd: ${JSON.stringify(cwd)}, model: ${JSON.stringify(model)}, gate: 'ungated', prompt: 'Run the shell command \`echo $$ > pid; exec sleep 60\` in the foreground, once.', mcpServers: { web: ${JSON.stringify(server)} } }));\n`);
    const child = spawn(process.execPath, [app], { stdio: 'ignore' });
    try { await until(() => existsSync(join(cwd, 'pid')) && readFileSync(join(cwd, 'pid'), 'utf8').trim() !== '', 60_000); } finally { child.kill('SIGKILL'); }
    const pids = [Number(readFileSync(join(cwd, 'pid'), 'utf8')), (JSON.parse(readFileSync(join(cwd, 'server.jsonl'), 'utf8')) as { pid: number }).pid];
    await until(() => !pids.some(running), 10_000);
  });
});
