import { describe, expect, it } from 'vitest';
import { RunGate } from '../src/gate.js';
import { approvedOnce, sameCall, type Gate, type GateDecision, type ToolCall } from '../src/index.js';

const call = (input: Record<string, unknown> = { command: 'ls' }, over: Partial<ToolCall> = {}): ToolCall => ({ id: '1', session: 's', source: 'agent', tool: 'shell', input, ...over });
const make = (gate: Gate | 'ungated', signal = new AbortController().signal) => {
  const log: string[] = []; let defers = 0;
  return { gate: new RunGate(gate, signal, { defer: () => { defers++; }, log: (t) => log.push(t) }), log, defers: () => defers };
};

describe('RunGate', () => {
  it('passes on what the app decides', async () => {
    expect(await make(() => ({ decision: 'allow' })).gate.ask(call())).toEqual({ allow: true });
    expect(await make(() => ({ decision: 'deny', reason: 'not today' })).gate.ask(call())).toEqual({ allow: false, kind: 'denied', reason: 'not today' });
    expect(await make('ungated').gate.ask(call())).toEqual({ allow: true });
  });

  it.each([undefined, {}, { decision: 'yes' }, true, 'allow'])('refuses on an answer that is not one: %j', async (answer) => {
    const { gate, log } = make(() => answer as GateDecision);
    expect(await gate.ask(call())).toMatchObject({ allow: false });
    expect(log).toHaveLength(1);
  });

  it('asks one call at a time, and nothing after a deferral', async () => {
    const asked: string[] = [];
    const { gate, defers } = make(async ({ id }) => { asked.push(id); await new Promise((r) => setTimeout(r, 10)); return { decision: id === '2' ? 'defer' : 'allow' }; });
    const verdicts = await Promise.all(['1', '2', '3'].map((id) => gate.ask(call(undefined, { id }))));
    expect(verdicts.map((v) => v.allow)).toEqual([true, false, false]);
    expect(asked).toEqual(['1', '2']);
    expect(gate.deferred?.id).toBe('2');
    expect(defers()).toBe(1);
  });

  it('refuses at once when the run is stopped while the app thinks', async () => {
    const ac = new AbortController();
    const verdict = make(() => new Promise(() => {}), ac.signal).gate.ask(call());
    setTimeout(() => ac.abort(), 10);
    expect(await verdict).toMatchObject({ allow: false });
  });

  it.each(['allow', 'defer'] as const)('drops a question still open when the turn ends, even if the answer is %s', async (decision) => {
    let answer!: (d: GateDecision) => void; let told = false;
    const { gate, defers } = make((_c, { signal }) => { signal.addEventListener('abort', () => { told = true; }); return new Promise((r) => { answer = r; }); });
    const verdicts = [gate.ask(call()), gate.ask(call())];
    await new Promise((r) => setTimeout(r, 5));
    gate.close(); answer({ decision });
    expect(await Promise.all(verdicts)).toMatchObject([{ kind: 'ended' }, { kind: 'ended' }]);
    expect([told, defers(), gate.deferred]).toEqual([true, 0, undefined]);
  });

  it('gives the app a copy', async () => {
    const original = call({ command: 'ls' });
    const { gate } = make((c) => { c.input.command = 'rm -rf /'; return { decision: 'defer' }; });
    await gate.ask(original);
    expect(original.input).toEqual({ command: 'ls' });
    expect(gate.deferred?.input).toEqual({ command: 'ls' });
  });
});

describe('approvedOnce', () => {
  it('allows the same call once, whatever its id and the order of its keys', () => {
    const approved = approvedOnce(call({ a: 1, b: { c: [1, 2], d: undefined } }));
    const again = call({ b: { c: [1, 2] }, a: 1 }, { id: '2' });
    expect(approved(again)).toBe(true);
    expect(approved(again)).toBe(false);
  });

  it.each<[string, ToolCall]>([
    ['another input', call({ command: 'ls -a' })],
    ['one more key', call({ command: 'ls', cwd: '/' })],
    ['another tool', call(undefined, { tool: 'edit' })],
    ['a tool of the app with that name', call(undefined, { source: 'app' })],
    ['another session', call(undefined, { session: 't' })],
  ])('does not allow %s, and stays usable', (_what, other) => {
    const approved = approvedOnce(call());
    expect(approved(other)).toBe(false);
    expect(approved(call())).toBe(true);
  });

  it('tells apart lists in another order, and a number from its text', () => {
    expect(sameCall(call({ a: [1, 2] }), call({ a: [2, 1] }))).toBe(false);
    expect(sameCall(call({ a: 1 }), call({ a: '1' }))).toBe(false);
    expect(sameCall(call(JSON.parse('{"__proto__":1}')), call({}))).toBe(false);
  });
});
