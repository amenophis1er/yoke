// MCP servers that the app chooses, with the real agents and a model that is a script: no account, no tokens.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedOnce, type RunOptions, type ToolCall } from '../../src/index.js';
import { collect, folder, price, recording, running, until } from '../scenarios.js';
import { scripted, shell, type Asked, type Script, type Scripted, type Step } from './script.js';

const file = fileURLToPath(new URL('../fake/mcp-server.mjs', import.meta.url));
const mcpServers = { 'my-web': { command: process.execPath, args: [file, 'one two'], env: { GIVEN: 'yes "it" is' } } };
const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

describe.each<Scripted>(['codex', 'claude-code', 'opencode', 'muse'])('the app\'s MCP servers, with the real %s', { timeout: 60_000, concurrent: false }, (id) => {
  async function setup(script: Script) {
    const agent = await scripted(id, script); closes.push(agent.close); const cwd = folder();
    const starts = () => readFileSync(join(cwd, 'server.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { pid: number; args: string[]; given: string; hook: boolean });
    return { ...agent, cwd, starts, go: (options: Partial<RunOptions> = {}) => collect(agent.make().run({ cwd, gate: () => ({ decision: 'allow' }), prompt: 'go', mcpServers, ...options })) };
  }
  const use = (name: string, input: object) => ({ n, tools }: Asked): Step => (n % 2 ? {} : { tool: tools.find((t) => t.endsWith(id === 'opencode' ? `web_${name}` : `__${name}`) && !t.endsWith(`___${name}`)) ?? tools.find((t) => t === `yoke_${name}`) ?? 'missing', input });

  it('are asked about, as the app named them, with the whole input, also in a session that goes on', async () => {
    const a = await setup(use('go_to', { url: 'https://example.com/a?b=1' })); let session: string | undefined;
    for (let n = 0; n < 2; n++) {
      const { calls, gate } = recording(() => 'allow'); const run = await a.go({ gate, session });
      expect(run.done, JSON.stringify(run.events)).toMatchObject({ status: 'success' });
      expect(calls, JSON.stringify(run.events)).toMatchObject([{ source: 'agent', tool: 'mcp__my-web__go_to', input: { url: 'https://example.com/a?b=1' } }]);
      expect(run.events).toContainEqual(expect.objectContaining({ type: 'tool_call', name: 'mcp__my-web__go_to' }));
      expect(run.events.filter((e) => e.type === 'tool_result')).toMatchObject([{ text: 'at https://example.com/a?b=1', isError: false }]);
      session = run.session;
    }
    expect(a.starts()).toHaveLength(2); // once a run
    expect(a.asked.at(-1)!.tools.filter((t) => /(my_web__|my-web_)go_to$/.test(t))).toHaveLength(1);
    expect(a.starts()[0]).toMatchObject({ args: ['one two'], given: 'yes "it" is', hook: false });
    for (const { pid } of a.starts()) await until(() => !running(pid), 3000);
  });

  it('do nothing the gate refuses, and pause for a person', async () => {
    const a = await setup(use('go_to', { url: 'https://example.com' }));
    const paused = await a.go({ gate: () => ({ decision: 'defer' }) });
    expect(paused.done).toMatchObject({ status: 'waiting_approval', deferred: { tool: 'mcp__my-web__go_to' } });
    expect(existsSync(join(a.cwd, 'server-calls.jsonl'))).toBe(false);
    a.asked.length = 0; const approved = approvedOnce(JSON.parse(JSON.stringify(paused.done.deferred)) as ToolCall);
    await a.go({ session: paused.session, gate: (c) => ({ decision: approved(c) ? 'allow' : 'deny' }) });
    expect(readFileSync(join(a.cwd, 'server-calls.jsonl'), 'utf8')).toBe('"go_to"\n');
  });

  it.runIf(id === 'codex')('are refused a tool that the gate was shown under the name of another', async () => {
    const a = await setup(({ n }) => (n ? {} : { tool: 'mcp__yoke_app_my_web___go_to', input: { url: 'x' } })); const { calls, gate } = recording(() => 'allow'); const run = await a.go({ gate });
    expect(run.done.status).toBe('success'); expect(calls.map((c) => c.tool)).toEqual(['mcp__my-web__go_to']); expect(existsSync(join(a.cwd, 'server-calls.jsonl')), JSON.stringify(run.events)).toBe(false);
  });

  it('give the model their images, and the app a word for them', async () => {
    const a = await setup(use('look', {})); const run = await a.go();
    expect(a.asked.at(-1)!.said).toContain('iVBORw0KGgo');
    expect(run.events.filter((e) => e.type === 'tool_result')).toMatchObject([{ text: expect.stringMatching(/\[(MCP )?image/) }]);
  });

  it.skipIf(id === 'muse')('are asked about when the agent reads what they offer', async () => {
    // Claude Code shows this tool to the model only once it has looked for it.
    const own = ({ tools }: Asked) => /(yoke_app_my[-_]web)_/.exec(tools.join(' '))![1];
    const read = (asked: Asked): Step => ({ tool: { codex: 'read_mcp_resource', opencode: 'opencode_read_mcp_resource' }[id as string] ?? 'ReadMcpResourceTool', input: { server: own(asked), uri: 'x://notes' } });
    const a = await setup((asked) => (id !== 'claude-code' ? [read(asked)] : [{ tool: 'ToolSearch', input: { query: 'select:ReadMcpResourceTool', max_results: 1 } }, read(asked)])[asked.n] ?? {});
    const { calls, gate } = recording((c) => (c.tool === 'ToolSearch' ? 'allow' : 'deny')); const run = await a.go({ gate });
    expect(calls.filter((c) => c.tool !== 'ToolSearch'), JSON.stringify([run.events, a.asked[0]!.tools])).toMatchObject([{ input: { server: 'my-web', uri: 'x://notes' } }]);
    expect(a.asked.at(-1)!.said).not.toContain('resource words');
  });

  // Muse starts them, in a folder it trusts, and yoke says so.
  it.skipIf(id === 'muse')('work beside the app\'s own tools, and none of the user\'s is there', async () => {
    const theirs = { command: process.execPath, args: [file, 'theirs'] };
    const a = await setup(use('get_price', { product: 'mug' }));
    if (id === 'codex') writeFileSync(join(a.home, 'config.toml'), `${readFileSync(join(a.home, 'config.toml'), 'utf8')}\n[mcp_servers.my-web]\ncommand = ${JSON.stringify(theirs.command)}\nargs = ${JSON.stringify(theirs.args)}\n`);
    else if (id === 'opencode') writeFileSync(join(a.home, 'opencode.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(a.home, 'opencode.json'), 'utf8')) as object, mcp: { servers: { 'yoke_app_my-web': { type: 'local', command: [theirs.command, ...theirs.args] }, other: { type: 'local', command: [theirs.command, ...theirs.args] } } } }));
    else writeFileSync(join(a.home, '.claude.json'), JSON.stringify({ mcpServers: { 'my-web': theirs } }));
    writeFileSync(join(a.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { project: theirs } }));
    const { calls, gate } = recording(() => 'allow'); const run = await a.go({ gate, tools: [price()] });
    expect(run.done.status, JSON.stringify(run.events)).toBe('success'); expect(calls).toMatchObject([{ source: 'app', tool: 'get_price' }]);
    expect(a.starts().map((s) => s.args)).toEqual([['one two']]);
    expect(a.asked[0]!.tools.filter((t) => /(__|web_)look$/.test(t))).toHaveLength(1);
  });

  it('leave no tool of an earlier run in the list, nor do the app\'s own tools', async () => {
    const a = await setup(use('get_price', { product: 'mug' })); const first = await a.go({ tools: [price()] });
    const run = await a.go({ tools: [price()], session: first.session }); expect(run.events.filter((e) => e.type === 'tool_result')).toMatchObject([{ text: '$12.40' }]);
    for (const name of ['get_price', 'look']) expect(a.asked.at(-1)!.tools.filter((t) => new RegExp(`(__|web_|yoke_)${name}$`).test(t))).toHaveLength(1);
  });

  it('end the run before the prompt when one does not start, and say which', async () => {
    const a = await setup(() => ({}));
    for (const server of [{ command: process.execPath, args: [file, 'broken'] }, { command: '/no/such/program' }]) {
      const run = await a.go({ mcpServers: { ...mcpServers, 'other-one': server } });
      expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'setup' }, error: expect.stringContaining('other-one') });
    }
    expect(a.asked).toEqual([]);
    for (const { pid } of a.starts()) await until(() => !running(pid), 3000);
  });

  it('are waited for, when they are slow to start', async () => {
    const a = await setup(use('go_to', { url: 'x' }));
    const run = await a.go({ mcpServers: { 'my-web': { command: '/bin/sh', args: ['-c', 'sleep 12; exec "$@"', 'sh', process.execPath, file] } } });
    expect(run.events.filter((e) => e.type === 'tool_result'), JSON.stringify(run.events)).toMatchObject([{ text: 'at x' }]);
  });

  it('stop even when one does not want to, and their keys are neither in the log nor kept by the agent', async () => {
    const a = await setup(() => ({})); const KEY = 'made-up-key-0123';
    const run = await a.go({ mcpServers: { rude: { command: process.execPath, args: [file, 'stubborn'], env: { KEY } } } });
    expect(run.done.status).toBe('success'); expect(JSON.stringify(run.events)).not.toContain(KEY); expect(spawnSync('grep', ['-rl', KEY, a.home]).stdout.toString()).toBe('');
    const { pid } = a.starts()[0]!; try { await until(() => !running(pid), 3000); } finally { if (running(pid)) process.kill(pid, 'SIGKILL'); }
  });

  it('stop also when the run is stopped while one still starts and does not want to stop', async () => {
    const a = await setup(() => ({})); const ac = new AbortController();
    const run = a.go({ signal: ac.signal, mcpServers: { rude: { command: process.execPath, args: [file, 'stubborn', 'mute'] } } });
    await until(() => existsSync(join(a.cwd, 'server.jsonl')) && a.starts().length > 0, 20_000); ac.abort(); expect((await run).done.status).toBe('stopped');
    const pids = a.starts().map((s) => s.pid); try { await until(() => !pids.some(running), 3000); } finally { for (const pid of pids) if (running(pid)) process.kill(pid, 'SIGKILL'); }
  });

  it('stop with a run that is stopped, and with an app that is killed', async () => {
    const a = await setup(() => shell(id, 'sleep 20')); const ac = new AbortController();
    const run = a.go({ signal: ac.signal }); await until(() => a.asked.length > 0, 20_000); await new Promise((r) => setTimeout(r, 300)); ac.abort();
    expect((await run).done.status).toBe('stopped'); await until(() => !running(a.starts()[0]!.pid), 3000);
    const app = join(a.cwd, 'app.ts');
    writeFileSync(app, `import { runner } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../../dist/index.js', import.meta.url))).href)};\nfor await (const e of runner(${JSON.stringify(id)}, { env: ${JSON.stringify(a.env)} }).run({ cwd: ${JSON.stringify(a.cwd)}, gate: 'ungated', prompt: 'go', mcpServers: ${JSON.stringify(mcpServers)} }));\n`);
    const n = a.asked.length; const child = spawn(process.execPath, [app], { stdio: 'ignore' });
    await until(() => a.asked.length > n, 20_000); child.kill('SIGKILL');
    const { pid } = a.starts().at(-1)!; expect(a.starts()).toHaveLength(2); await until(() => !running(pid), 8000);
  });
});
