import { existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { approvedOnce } from '../src/index.js';
import type { AppTool, DoneEvent, Gate, RunEvent, Runner, RunOptions, RunTrace, RunTraceEnd, ToolCall } from '../src/index.js';

/**
 * What every runner must do, asked in words a real agent follows. The fake agent runs them here; each real runner runs
 * them against its own agent. `make` gives a new runner each time, so nothing is carried over in memory.
 */
export function scenarios(name: string, make: () => Runner, timeout = 100_000, model?: string): void {
  const base = { systemPrompt: 'You are a careful assistant. Do exactly what is asked, nothing more.', model } satisfies Partial<RunOptions>;
  describe(`${name}: the scenarios`, { timeout }, () => {
    it('calls the app\'s own tool, through the gate', async () => {
      const cwd = folder();
      const inputs: unknown[] = [];
      const { calls, gate } = recording(() => 'allow');
      const run = await collect(make().run({ ...base, cwd, gate, tools: [price((input) => inputs.push(input))], prompt: 'Call the get_price tool for "blue mug" and tell me the price.' }));
      expect(run.done.status).toBe('success');
      expect(inputs).toEqual([{ product: 'blue mug' }]);
      expect(calls.filter((c) => c.source === 'app')).toMatchObject([{ tool: 'get_price', input: { product: 'blue mug' }, session: run.session }]);
      expect(run.text).toContain('12.40');
    });

    it('asks before a command, then runs it', async () => {
      const cwd = folder();
      const read: RunEvent[] = [];
      const shown: boolean[] = []; // whether the app had read the call's event when its gate was asked about it
      const { calls, gate } = recording((call) => {
        expect(existsSync(join(cwd, 'made.txt'))).toBe(false);
        shown.push(read.some((e) => e.type === 'tool_call' && e.id === call.id));
        return 'allow';
      });
      const run = await collect(make().run({ ...base, cwd, gate, prompt: 'Run the shell command `touch made.txt`, then say done.' }), read);
      expect(run.done.status).toBe('success');
      expect(shown[0]).toBe(true);
      expect(calls.some((c) => c.source === 'agent' && JSON.stringify(c.input).includes('touch made.txt'))).toBe(true);
      expect(existsSync(join(cwd, 'made.txt'))).toBe(true);
      expect(run.events.some((e) => e.type === 'tool_call')).toBe(true);
      expect(run.events.some((e) => e.type === 'tool_result' && !e.isError)).toBe(true);
    });

    it('does not run what the gate refuses', async () => {
      const cwd = folder();
      const { calls, gate } = recording(() => 'deny');
      const run = await collect(make().run({ ...base, cwd, gate, tools: [price()], prompt: 'Run the shell command `touch denied.txt`. If it is refused, do not work around it: just say refused.' }));
      expect(calls.length).toBeGreaterThan(0);
      expect(run.done.status).toBe('success');
      expect(existsSync(join(cwd, 'denied.txt'))).toBe(false);
    });

    it('pauses for a person, and goes on later in the same session', async () => {
      const cwd = folder();
      const first = recording(() => 'defer');
      const paused = await collect(make().run({ ...base, cwd, gate: first.gate, prompt: 'The code word of this conversation is pelican. Run the shell command `touch approved.txt`, then say done.' }));
      expect(paused.done.status).toBe('waiting_approval');
      expect(paused.done.deferred).toEqual(first.calls[0]);
      expect(first.calls).toHaveLength(1);
      expect(existsSync(join(cwd, 'approved.txt'))).toBe(false);

      // Stored and read back, as an app does between two processes.
      const approved = approvedOnce(JSON.parse(JSON.stringify(paused.done.deferred)) as ToolCall);
      const run = await collect(make().run({
        ...base, cwd, session: paused.session, gate: (call) => (approved(call) ? { decision: 'allow' } : { decision: 'deny' }),
        prompt: 'The human approved it. Make that same call again now, then tell me the code word of this conversation.',
      }));
      expect(run.done.status).toBe('success');
      expect(run.session).toBe(paused.session);
      expect(existsSync(join(cwd, 'approved.txt'))).toBe(true);
      expect(run.text).toContain('pelican');
    });

    it('stops when told to, and stops the command it was running', async () => {
      const cwd = folder();
      const ac = new AbortController();
      const pidFile = join(cwd, 'pid.txt');
      const run = collect(make().run({ ...base, cwd, gate: () => ({ decision: 'allow' }), signal: ac.signal, prompt: 'Run the shell command `echo $$ > pid.txt; exec sleep 45`, then say done.' }));
      const pid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')), timeout);
      const at = Date.now();
      ac.abort();
      expect((await run).done.status).toBe('stopped');
      expect(Date.now() - at).toBeLessThan(10_000);
      await until(() => !running(pid), 3000);
    });

    it('ends when it has made the calls it may, and its session can go on', async () => {
      const cwd = folder();
      const { calls, gate } = recording(() => 'allow');
      const run = await collect(make().run({ ...base, cwd, gate, maxToolCalls: 2, prompt: 'Run these three shell commands, each in a call of its own, and wait for the result of each before you make the next: `touch one.txt`, `touch two.txt`, `touch three.txt`. Then say done.' }));
      expect(run.done).toMatchObject({ status: 'limit', limitedBy: 'maxToolCalls', error: expect.stringContaining('2 tool calls') });
      expect(calls).toHaveLength(2);
      expect(existsSync(join(cwd, 'two.txt'))).toBe(true);
      expect(existsSync(join(cwd, 'three.txt'))).toBe(false);
      const next = await collect(make().run({ ...base, cwd, gate, session: run.session, maxToolCalls: 2, prompt: 'Make no more calls: only say done.' }));
      expect(next.done.status).toBe('success');
    });

    it('reports what the run used', async () => {
      const runner = make();
      const traces: RunTrace[] = [];
      const run = await collect(runner.run({ ...base, cwd: folder(), gate: () => ({ decision: 'allow' }), prompt: 'Say done.', onTrace: (t) => { traces.push(t); } }));
      expect(traces).toMatchObject([{ type: 'start', agent: runner.id }, {
        type: 'end', ok: true, session: run.session, agentVersion: expect.stringMatching(/^\d+\.\d+\.\d+/), model: expect.stringMatching(/\w/), usage: run.done.usage, firstOutputMs: expect.any(Number),
      }]);
      const usual = (await runner.models()).find((m) => m.isDefault)?.id;
      if (usual && usual !== 'default') expect((traces[1] as RunTraceEnd).model).toBe(usual);
      if (runner.can.usage !== 'none') expect(run.done.usage).toMatchObject({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) });
      if (runner.can.usage === 'cost') expect(run.done.usage?.costUsd).toBeGreaterThan(0);
    });
  });
}

/** A folder with a stand-in for every agent, for the PATH: detect() would otherwise start those of this machine. */
export function fakes(): string {
  const bin = folder();
  for (const name of ['claude', 'codex', 'opencode', 'muse', 'agy']) symlinkSync(fileURLToPath(new URL(`./fake/${name}.mjs`, import.meta.url)), join(bin, name));
  return bin;
}

/** The folders made for these tests, by their real path. */
export const folders: string[] = [];

export function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'yoke-'));
  folders.push(realpathSync(path));
  writeFileSync(join(path, 'secret.txt'), 'code 7341\n');
  return path;
}

export function price(onCall: (input: Record<string, unknown>) => void = () => {}): AppTool {
  return {
    name: 'get_price', description: 'The price of a product.',
    inputSchema: { type: 'object', properties: { product: { type: 'string' } }, required: ['product'] },
    run: (input) => { onCall(input); return '$12.40'; },
  };
}

export function recording(decide: (call: ToolCall) => 'allow' | 'deny' | 'defer'): { calls: ToolCall[]; gate: Gate } {
  const calls: ToolCall[] = [];
  return { calls, gate: (call) => { calls.push(call); return { decision: decide(call) }; } };
}

/** Reads a run to its end, checking what holds for all of them: the session first, one done event, last. */
export async function collect(run: AsyncIterable<RunEvent>, events: RunEvent[] = []): Promise<{ events: RunEvent[]; done: DoneEvent; session: string; text: string }> {
  for await (const event of run) events.push(event);
  const done = events.at(-1)!;
  if (done.type !== 'done') throw new Error('the last event is not done');
  expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
  const first = events.find((e) => e.type !== 'log')!;
  if (first.type !== 'done') expect(first.type).toBe('session');
  return { events, done, session: first.type === 'session' ? first.id : '', text: events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('') };
}

export async function until<T>(check: () => T | false | undefined, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; ;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error('it did not happen in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
