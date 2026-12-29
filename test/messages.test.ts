import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runner, type AgentId, type RunEvent, type RunOptions } from '../src/index.js';
import { Messages } from '../src/messages.js';
import { fakeRunner } from './fake/runner.js';
import { folder } from './scenarios.js';

const file = { 'claude-code': 'claude', codex: 'codex', muse: 'muse' };
const all = ['claude-code', 'codex', 'muse'] as const;
/** Runs the steps, saying each message as the run reaches its moment. */
async function go(id: keyof typeof file, steps: object[], say: (send: (text: string) => string | undefined, event: RunEvent) => void, options: Partial<RunOptions> = {}) {
  const path = fileURLToPath(new URL(`./fake/${file[id]}.mjs`, import.meta.url)); const cwd = folder();
  const run = runner(id, { path }).run({ cwd, gate: () => ({ decision: 'allow' }), prompt: JSON.stringify(steps), ...options });
  const events: RunEvent[] = [];
  for await (const event of run) { events.push(event); say((text) => run.send(text), event); }
  const done = events.at(-1)!; if (done.type !== 'done') throw new Error('no done');
  const wire = readFileSync(join(cwd, 'requests.jsonl'), 'utf8');
  return { run, events, done, wire, seen: events.flatMap((e) => (e.type === 'message_seen' ? [e.id] : [])), text: events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join(' ') };
}

describe.each(all)('a message during a run, with %s', (id) => {
  const first = id === 'codex' ? { item: { type: 'agentMessage', id: 'a', text: 'hello' } } : { text: 'hello' };
  const onHello = (say: (send: (text: string) => string | undefined) => void) => (send: (text: string) => string | undefined, e: RunEvent) => { if (e.type === 'text' && e.text === 'hello') say(send); };

  it('reaches the agent at its next step, in order, and is told of once it has answered', async () => {
    const ids: (string | undefined)[] = [];
    const run = await go(id, [first, { wait: 300, fold: true }, { command: 'true' }], onHello((send) => { ids.push(send('one'), send('two')); }));
    expect(run.text).toContain('got one,two');
    expect(run.seen).toEqual(ids);
    expect(run.events.findIndex((e) => e.type === 'message_seen')).toBeLessThan(run.events.findIndex((e) => e.type === 'text' && e.text.includes('got')));
    expect(run.done).toMatchObject({ status: 'success' }); expect(run.done.unseen).toBeUndefined();
  });

  it('sent before the run is read goes after the prompt', async () => {
    const path = fileURLToPath(new URL(`./fake/${file[id]}.mjs`, import.meta.url));
    const run = runner(id, { path }).run({ cwd: folder(), gate: 'ungated', prompt: JSON.stringify([{ wait: 300, fold: true }]) });
    const sent = [run.send('early'), run.send('next')]; const events: RunEvent[] = [];
    for await (const e of run) events.push(e);
    expect(events.filter((e) => e.type === 'message_seen').map((e) => e.id)).toEqual(sent);
    expect(events.some((e) => e.type === 'text' && e.text.includes('early'))).toBe(true);
  });

  it('that comes with the last words is still answered, in the same run', async () => {
    let sent: string | undefined;
    const run = await go(id, [first, { wait: 200 }], onHello((send) => { sent = send('late'); }));
    expect(run.text).toMatch(/(then|got) late/); expect(run.seen).toEqual([sent]); expect(run.done.status).toBe('success');
  });

  it.each(['stop', 'defer', 'limit'] as const)('is told of as unseen when the run ends before it got it: %s, and no other is taken', async (how) => {
    const ac = new AbortController(); let sent: string | undefined; let then: string | undefined = 'not asked';
    const run = await go(id, [first, { wait: 300 }, { command: 'true' }, { wait: 3000 }], (send, e) => {
      if (e.type === 'text' && e.text === 'hello') { sent = how === 'stop' ? send('x') : undefined; if (how === 'stop') { ac.abort(); then = send('y'); } }
      if (how !== 'stop' && e.type === 'tool_result') then = send('y');
    }, { signal: ac.signal, ...(how === 'defer' && { gate: () => ({ decision: 'defer' as const }) }), ...(how === 'limit' && { maxToolCalls: 1, prompt: JSON.stringify([first, { command: 'true' }, { command: 'true' }, { wait: 3000 }]) }) });
    expect(run.done.status).toBe({ stop: 'stopped', defer: 'waiting_approval', limit: 'limit' }[how]);
    if (how === 'stop') expect(run.done.unseen).toEqual([{ id: sent, inSession: false }]);
    if (how !== 'limit') expect(then).toBeUndefined();
    expect(run.run.send('after')).toBeUndefined(); expect(run.wire).not.toContain('"after"');
  });

  it('is not given to an agent that was stopped before it got its prompt', async () => {
    const ac = new AbortController(); let sent: string | undefined;
    const run = await go(id, [{ wait: 300 }], (send, e) => { if (e.type === 'session') { sent = send('x'); ac.abort(); } }, { signal: ac.signal });
    expect(run.done).toMatchObject({ status: 'stopped', unseen: [{ id: sent, inSession: false }] }); expect(run.wire).not.toContain('turn/steer'); expect(run.seen).toEqual([]);
  });

  it('must be text', () => {
    const run = runner(id, { path: '/x' }).run({ cwd: '/', gate: 'ungated', prompt: '' });
    for (const bad of ['', ' \n', 5]) expect(() => run.send(bad as string)).toThrow(expect.objectContaining({ code: 'invalid_options' }));
  });
});

it('that Codex saved but the model never answered is said to be in the session', async () => {
  let sent: string | undefined;
  const run = await go('codex', [{ item: { type: 'agentMessage', id: 'a', text: 'hello' } }, { wait: 300, fail: { message: 'broken' } }], (send, e) => { if (e.type === 'text') sent = send('x'); });
  expect(run.done).toMatchObject({ status: 'error', error: 'broken', unseen: [{ id: sent, inSession: true }] });
  expect(run.seen).toEqual([]);
});

it('that Claude Code gets after a turn that failed is answered, and the failure is in the log', async () => {
  let sent: string | undefined;
  const run = await go('claude-code', [{ text: 'hello' }, { wait: 200, result: { is_error: true, result: 'it broke' } }], (send, e) => { if (e.type === 'text' && e.text === 'hello') sent = send('x'); });
  expect(run.done.status).toBe('success'); expect(run.seen).toEqual([sent]);
  expect(run.events).toContainEqual({ type: 'log', text: expect.stringContaining('it broke') });
});

it('that Claude Code goes on with, and crashes, is not told as the failure of the turn before', async () => {
  const run = await go('claude-code', [{ text: 'hello' }, { wait: 200, result: { is_error: true, result: 'it broke' } }], (send, e) => { if (e.type === 'text' && e.text === 'hello') send('crash'); });
  expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'exited' }, error: expect.not.stringContaining('it broke') });
});

describe('a message to Muse', () => {
  const onHello = (say: (send: (text: string) => string | undefined) => void) => (send: (text: string) => string | undefined, e: RunEvent) => { if (e.type === 'text' && e.text === 'hello') say(send); };
  afterEach(() => vi.unstubAllEnvs());

  it.each([['a stop', { wait: 3000 }, 'stopped'], ['a failure', { wait: 300, fail: { kind: 'modelError', message: 'broken' } }, 'error']] as const)('is taken back at %s, or the next run would begin with it', async (_, step, status) => {
    const ac = new AbortController(); let sent: string | undefined;
    const run = await go('muse', [{ text: 'hello' }, step], onHello((send) => { sent = send('x'); if (status === 'stopped') setTimeout(() => ac.abort(), 150); }), { signal: ac.signal });
    expect(run.done).toMatchObject({ status, unseen: [{ id: sent, inSession: false }] });
    expect(run.wire).toContain('"method":"turn/unqueue"'); expect(run.text).toBe('hello');
  });

  it('that it takes up as it is asked back is told of once, as seen', async () => {
    vi.stubEnv('FAKE_LATE', '1'); const ac = new AbortController(); let sent: string | undefined;
    const run = await go('muse', [{ text: 'hello' }, { wait: 3000 }], onHello((send) => { sent = send('x'); setTimeout(() => ac.abort(), 150); }), { signal: ac.signal });
    expect(run.seen).toEqual([sent]); expect(run.done.status).toBe('stopped'); expect(run.done.unseen).toBeUndefined();
  });

  it.each([['fails', {}], ['ends with an error of yoke\'s', { FAKE_NO_WORD: '1' }]] as const)('is not taken any more, nor left behind, once its turn %s', async (_, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.stubEnv('FAKE_DEAF', '1'); const sent: (string | undefined)[] = [];
    const run = await go('muse', [{ text: 'hello' }, { wait: 200, ...(!('FAKE_NO_WORD' in env) && { fail: { kind: 'modelError', message: 'broken' } }) }], onHello((send) => { sent.push(send('x')); }));
    expect(run.done).toMatchObject({ status: 'error', unseen: [{ id: sent[0], inSession: false }] });
    expect(run.wire).toContain('"method":"turn/unqueue"'); expect(run.run.send('y')).toBeUndefined();
  });

  it('that it never takes up does not keep the run waiting forever', { timeout: 15_000 }, async () => {
    vi.stubEnv('FAKE_DEAF', '1'); let sent: string | undefined;
    const run = await go('muse', [{ text: 'hello' }, { wait: 200 }, { quiet: true }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success', unseen: [{ id: sent, inSession: false }] });
  });

  it('that it refuses is said to be unseen, and why is in the log', async () => {
    vi.stubEnv('FAKE_REFUSES', '1'); let sent: string | undefined;
    const run = await go('muse', [{ text: 'hello' }, { wait: 300 }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success', unseen: [{ id: sent, inSession: false }] });
    expect(run.events).toContainEqual({ type: 'log', text: 'Muse did not take a message: not now' });
  });
});

it('is refused for an agent that cannot be told anything while it works', () => {
  for (const id of ['opencode'] satisfies AgentId[]) {
    const it = runner(id, { path: '/x' }); expect(it.can.send).toBe(false);
    expect(() => it.run({ cwd: '/', gate: 'ungated', prompt: '' }).send('x')).toThrow(expect.objectContaining({ code: 'no_send' }));
  }
  expect(() => fakeRunner({ home: '/' }).run({ cwd: '/', gate: 'ungated', prompt: '' }).send('x')).toThrow(expect.objectContaining({ code: 'no_send' }));
});

it('is counted once, whatever order the agent says things in', () => {
  const seen = vi.fn(); const m = new Messages(); m.seen = seen; const got: string[] = []; const a = m.send('a')!;
  m.deliver(({ text }) => got.push(text)); const b = m.send('b')!;
  expect(got).toEqual(['a', 'b']); m.answered(); expect(seen).not.toHaveBeenCalled();
  m.saved('someone else\'s'); m.saved(a); expect(m.waiting).toBe(true); m.answered(); m.answered(); m.saved(a);
  expect(seen.mock.calls).toEqual([[a]]); m.saved(b); expect(m.waiting).toBe(false); expect(m.left).toEqual([{ id: b, inSession: true }]);
  m.close(); expect(m.send('c')).toBeUndefined();
});
