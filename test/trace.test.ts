import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runner, type AgentId, type Gate, type RunOptions, type RunTrace, type RunTraceEnd, type Usage } from '../src/index.js';
import { createRunner } from '../src/runner.js';
import { fakeRunner, type FakeOptions } from './fake/runner.js';
import { collect, folder, price } from './scenarios.js';

const home = folder();
const allow: Gate = () => ({ decision: 'allow' });
const traced = async (options: Partial<RunOptions> = {}, fake: Partial<FakeOptions> = {}) => {
  const traces: RunTrace[] = [];
  const run = await collect(fakeRunner({ home, ...fake }).run({ prompt: 'x', cwd: folder(), gate: allow, onTrace: (t) => { traces.push(t); }, ...options }));
  expect(traces.map((t) => t.type)).toEqual(['start', 'end']);
  return { ...run, start: traces[0]!, end: traces[1] as RunTraceEnd };
};
const run = (command: string) => `Run the shell command \`${command}\`, then say done.`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the records of a run', () => {
  it('say what happened, with one id, and nothing the run was about', async () => {
    const before = Date.now();
    const { start, end, session, done } = await traced({
      traceId: 'task-42', model: 'some/model', tools: [price()], systemPrompt: 'SECRET-system',
      gate: async (call) => { await pause(60); return call.source === 'app' ? { decision: 'allow' } : { decision: 'deny', reason: 'SECRET-reason' }; },
      prompt: 'Call the get_price tool for "SECRET-mug". Run the shell command `echo SECRET-command`.',
    });
    expect(start).toEqual({ type: 'start', v: 1, id: expect.stringMatching(/^[0-9a-f]{32}$/), traceId: 'task-42', agent: 'fake', startedAt: expect.any(Number), resumed: false, requestedModel: 'some/model' });
    expect(start.startedAt).toBeGreaterThanOrEqual(before);
    expect(end).toEqual({
      ...start, type: 'end', session, agentVersion: '1.2.3', model: 'fake/model', ok: true, status: 'success', toolCallCount: 2, usage: done.usage,
      durationMs: expect.any(Number), setupMs: expect.any(Number), firstOutputMs: expect.any(Number),
      gate: { asked: 2, allowed: 1, denied: 1, deferred: 0, failed: 0, waitedMs: expect.any(Number) },
    });
    expect(end.gate!.waitedMs).toBeGreaterThanOrEqual(110);
    expect(end.setupMs!).toBeLessThanOrEqual(end.firstOutputMs!);
    expect(end.firstOutputMs! + end.gate!.waitedMs).toBeLessThanOrEqual(end.durationMs + 1);
    expect(JSON.stringify([start, end])).not.toMatch(/SECRET|get_price|shell|yoke-|12\.40/);
  });

  it('tell a pause, and the run that goes on from it', async () => {
    const paused = await traced({ prompt: run('true'), gate: () => ({ decision: 'defer' }) });
    expect(paused.end).toMatchObject({ ok: true, status: 'waiting_approval', gate: { asked: 1, deferred: 1, allowed: 0 } });
    expect(paused.end).not.toHaveProperty('failure');
    const next = await traced({ prompt: 'x', session: paused.session });
    expect(next.start).toMatchObject({ resumed: true, session: paused.session });
    expect(next.end.id).not.toBe(paused.end.id);
  });

  it.each<[string, Partial<RunOptions>, Partial<FakeOptions>, Partial<RunTraceEnd>]>([
    ['its program ended', {}, { quirk: 'crash' }, { status: 'error', failure: { kind: 'exited' }, exitCode: 3 }],
    ['the agent failed', {}, { quirk: 'fail' }, { status: 'error', failure: { kind: 'agent' } }],
    ['there is no such session', { session: 'nothing' }, {}, { status: 'error', failure: { kind: 'setup' } }],
    ['its gate is too weak', {}, { actual: 'partial' }, { status: 'error', failure: { kind: 'gate' } }],
    ['it was stopped before it began', { signal: AbortSignal.abort() }, {}, { status: 'stopped', stoppedBy: 'signal', failure: { kind: 'stopped' } }],
  ])('say why it failed: %s', async (_, options, fake, expected) => {
    const { end } = await traced(options, fake);
    expect(end).toMatchObject({ ok: false, ...expected });
    if (expected.exitCode === undefined) { expect(end).not.toHaveProperty('exitCode'); expect(end).not.toHaveProperty('exitSignal'); }
  });

  it('tell who stopped it: the signal, or the app leaving', async () => {
    const ac = new AbortController();
    const stopped = await traced({ prompt: run('sleep 20'), signal: ac.signal, gate: () => { setTimeout(() => ac.abort(), 100); return { decision: 'allow' }; } });
    expect(stopped.end).toMatchObject({ ok: false, status: 'stopped', stoppedBy: 'signal', gate: { asked: 1, allowed: 1 } });
    const traces: RunTrace[] = [];
    for await (const event of fakeRunner({ home }).run({ prompt: run('sleep 20'), cwd: folder(), gate: allow, onTrace: (t) => { traces.push(t); } })) if (event.type === 'tool_call') break;
    expect(traces).toMatchObject([{ type: 'start' }, { type: 'end', status: 'stopped', stoppedBy: 'left' }]);
  });

  it('tell what stopped it first, whatever comes while it is cleaned up', async () => {
    const ends = async (byLeaving: boolean) => {
      const ac = new AbortController(); const traces: RunTrace[] = [];
      const slow = createRunner({ models: async () => [],
        id: 'slow', can: { gate: 'every-call', resume: true, hostTools: true, usage: 'none', send: false, readOnly: false, mcpServers: false },
        open: ({ cleanup }) => {
          cleanup(async () => { ac.abort(); await pause(20); });
          let stop = () => {};
          const stopped = new Promise<void>((resolve) => { stop = resolve; });
          return Promise.resolve({ id: 's', gate: 'every-call', used: () => undefined, stop, start: async () => { if (byLeaving) await stopped; return { status: 'stopped' }; } });
        },
      });
      for await (const event of slow.run({ prompt: 'x', cwd: folder(), gate: allow, signal: ac.signal, onTrace: (t) => { traces.push(t); } })) if (byLeaving && event.type === 'session') break;
      return (traces.at(-1) as RunTraceEnd).stoppedBy;
    };
    expect(await Promise.all([ends(false), ends(true)])).toEqual(['agent', 'left']);
  });

  it('count a gate that fails, one still asked at the end, and none for an ungated run', async () => {
    expect((await traced({ prompt: run('true'), gate: () => { throw new Error('x'); } })).end.gate).toMatchObject({ asked: 1, failed: 1, denied: 0 });
    const ac = new AbortController();
    const open = await traced({ prompt: run('true'), signal: ac.signal, gate: () => { setTimeout(() => ac.abort(), 80); return new Promise(() => {}); } });
    expect(open.end.gate).toMatchObject({ asked: 1, allowed: 0, denied: 0, deferred: 0, failed: 0 });
    expect(open.end.gate!.waitedMs).toBeGreaterThanOrEqual(70);
    expect((await traced({ prompt: run('true'), gate: 'ungated' })).end).not.toHaveProperty('gate');
  });

  it('leave out what does not look like what it should be', async () => {
    for (const model of ['/Users/me/models/x.gguf', '../x', 'https://me.example/x', 'sk-abcdefgh', 'two words', 'C:/x']) {
      expect((await traced({ model, traceId: 'a b' })).start).not.toHaveProperty('requestedModel');
    }
    expect((await traced({ traceId: 'a b' })).start).not.toHaveProperty('traceId');
    expect((await traced({ traceId: 'sk-proj-abcdef' })).start).not.toHaveProperty('traceId');
    expect((await traced({ model: 'claude-opus-5-6[1m]' })).start.requestedModel).toBe('claude-opus-5-6[1m]');
  });

  it('leave that out of what the agent says too, and tell a limit and a signal', async () => {
    const says = async (version: unknown, model: unknown, id: string) => {
      const traces: RunTrace[] = [];
      const odd = createRunner({ models: async () => [],
        id: 'odd', can: { gate: 'every-call', resume: true, hostTools: true, usage: 'none', send: false, readOnly: false, mcpServers: false },
        open: ({ about, exited }) => {
          about({ version, model });
          return Promise.resolve({
            id, gate: 'every-call', stop() {}, used: () => ({ inputTokens: 5, outputTokens: Number.NaN, note: 'SECRET' }) as Usage,
            start: () => { if (id !== 'killed') return Promise.resolve({ status: 'limit', error: 'SECRET' }); exited({ code: null, signal: 'SIGKILL' }); return Promise.reject(new Error('SECRET')); },
          });
        },
      });
      await collect(odd.run({ prompt: 'x', cwd: folder(), gate: allow, onTrace: (t) => { traces.push(t); } }));
      expect(JSON.stringify(traces)).not.toContain('SECRET');
      return traces.at(-1) as RunTraceEnd;
    };
    const odd = await says('1.2.3 of /Users/me', { a: 1 }, 'SECRET words');
    expect(odd).toMatchObject({ ok: false, status: 'limit', limitedBy: 'agent', failure: { kind: 'limit' }, usage: { inputTokens: 5 }, usagePartial: true });
    for (const field of ['agentVersion', 'model', 'session', 'exitCode']) expect(odd).not.toHaveProperty(field);
    const killed = await says('1.2.3', 'm', 'killed');
    expect(killed).toMatchObject({ failure: { kind: 'exited' }, exitSignal: 'SIGKILL', agentVersion: '1.2.3', model: 'm', session: 'killed' });
    expect(killed).not.toHaveProperty('exitCode');
  });

  it('never change the run: what the app does with them is ignored, and not waited for', async () => {
    for (const onTrace of [() => { throw new Error('x'); }, () => Promise.reject(new Error('x')), () => new Promise<void>(() => {})]) {
      const { done } = await collect(fakeRunner({ home }).run({ prompt: 'x', cwd: folder(), gate: allow, onTrace }));
      expect(done.status).toBe('success');
    }
  });

  it('come before the app reads the end of the run', async () => {
    const seen: string[] = [];
    for await (const event of fakeRunner({ home }).run({ prompt: 'x', cwd: folder(), gate: allow, onTrace: (t) => { seen.push(`trace ${t.type}`); } })) seen.push(event.type);
    expect(seen[0]).toBe('trace start');
    expect(seen.slice(-2)).toEqual(['trace end', 'done']);
  });
});

describe('each agent', () => {
  const go = async (id: AgentId, file: string, steps: object[]) => {
    const traces: RunTrace[] = [];
    await collect(runner(id, { path: fileURLToPath(new URL(`./fake/${file}.mjs`, import.meta.url)) }).run({ cwd: folder(), gate: allow, prompt: JSON.stringify(steps), onTrace: (t) => { traces.push(t); } }));
    return traces.at(-1) as RunTraceEnd;
  };
  it.each<[AgentId, string, string, string]>([
    ['claude-code', 'claude', '2.1.358', 'claude-x'], ['codex', 'codex', '0.180.0', 'gpt-x'], ['opencode', 'opencode', '2.5.1', 'p/m/1'], ['muse', 'muse', '1.5.5', 'muse-x'], ['antigravity', 'agy', '1.6.5', 'gem-a'],
  ])('gives its version, its model, and how its program ended: %s', async (id, file, agentVersion, model) => {
    const [fine, died] = await Promise.all([go(id, file, []), go(id, file, [{ exit: 9 }])]);
    expect(fine).toMatchObject({ agent: id, ok: true, agentVersion, model });
    expect(died).toMatchObject({ ok: false, failure: { kind: 'exited' }, exitCode: 9 });
    expect(died).not.toHaveProperty('usage');
    expect(fine).not.toHaveProperty('exitCode');
  });

  it('keeps what was used before its program ended, and leaves out the counts it was not given', async () => {
    const [claude, codex, opencode] = await Promise.all([
      go('claude-code', 'claude', [{ tasks: ['one'] }, { used: { cost: 0.5, input: 10, output: 3 } }, { result: {} }, { wait: 100 }, { exit: 9 }]),
      go('codex', 'codex', [{ usage: { inputTokens: 10, outputTokens: 0 }, thread: 'sub' }, { exit: 9 }]),
      go('opencode', 'opencode', [{ used: { input: 10, output: 0 } }, { wait: 100 }, { exit: 9 }]),
    ]);
    expect(claude).toMatchObject({ failure: { kind: 'exited' }, usage: { inputTokens: 10, outputTokens: 3, costUsd: 0.5 }, usagePartial: true });
    expect(codex).toMatchObject({ failure: { kind: 'exited' }, usagePartial: true });
    expect(codex.usage).toStrictEqual({ inputTokens: 10, outputTokens: 0 });
    expect(opencode).toMatchObject({ failure: { kind: 'exited' }, usagePartial: true });
    expect(opencode.usage).toStrictEqual({ inputTokens: 10, outputTokens: 0, costUsd: 0 });
  });
});
