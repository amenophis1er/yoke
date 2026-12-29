// What a run has used, told while it works: the real agents with a scripted model, which says 1 token in and 1 out each time.
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent, RunOptions } from '../../src/index.js';
import { collect, folder } from '../scenarios.js';
import { scripted, shell, type Script, type Scripted } from './script.js';

const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0)) end(); });

async function setup(id: Scripted, script: Script) {
  const a = await scripted(id, script); ends.push(a.close); const cwd = folder();
  const go = (more: Partial<RunOptions> = {}, on?: (e: RunEvent) => void) => {
    const run = a.make().run({ cwd, prompt: 'go', gate: () => ({ decision: 'allow' }), ...more });
    return collect((async function* () { for await (const e of run) { on?.(e); yield e; } })());
  };
  return { go, asked: a.asked };
}
const told = (events: RunEvent[]) => events.flatMap((e) => (e.type === 'usage' ? [e.usage] : []));

describe('what a run of the real Codex has used', { timeout: 30_000, concurrent: false }, () => {
  it('is told after each answer, in a new session and a resumed one, from nothing each time', async () => {
    const a = await setup('codex', ({ n }) => (n % 3 < 2 ? shell('codex', `echo ${n}`) : { say: 'done' }));
    const first = await a.go(); const second = await a.go({ session: first.session });
    for (const { events, done } of [first, second]) {
      expect(done.status).toBe('success');
      expect(told(events).map((u) => [u.inputTokens, u.outputTokens])).toEqual([[1, 1], [2, 2], [3, 3]]);
      expect(told(events).at(-1)).toEqual(done.usage);
      const order = events.map((e) => e.type).filter((t) => t === 'usage' || t === 'tool_call');
      expect(order).toEqual(['tool_call', 'usage', 'tool_call', 'usage', 'usage']);
    }
  });

  it('is nothing for a resumed run that the account has no more for, and not what the last one used', async () => {
    const a = await setup('codex', ({ n }) => (n < 1 ? { say: 'done' } : { limit: true }));
    const first = await a.go(); const { done, events } = await a.go({ session: first.session });
    expect(first.done.usage).toMatchObject({ inputTokens: 1 });
    expect(done.status).toBe('limit'); expect(done.usage?.inputTokens ?? 0).toBe(0); expect(told(events)).toEqual([]);
  });

  it('lets an app stop it in the middle of a turn', async () => {
    const a = await setup('codex', ({ n }) => (n < 20 ? shell('codex', `echo ${n}`) : { say: 'done' })); const ac = new AbortController();
    const run = await a.go({ signal: ac.signal }, (e) => { if (e.type === 'usage' && e.usage.inputTokens! >= 3) ac.abort(); });
    expect(run.done.status).toBe('stopped'); expect(run.done.usage!.inputTokens).toBeGreaterThanOrEqual(3);
    expect(a.asked.length).toBeLessThan(6);
  });
});

it('the real Claude Code tells it when it has answered', { timeout: 30_000, concurrent: false }, async () => {
  const a = await setup('claude-code', ({ n }) => (n ? { say: 'done' } : shell('claude-code', 'echo 1'))); const { events, done } = await a.go();
  expect(done.status).toBe('success'); expect(told(events)).toEqual([done.usage]);
});
