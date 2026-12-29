import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runner, type RunEvent, type RunOptions } from '../src/index.js';
import { Messages } from '../src/messages.js';
import { fakeRunner } from './fake/runner.js';
import { folder } from './scenarios.js';

const file = { 'claude-code': 'claude', codex: 'codex', muse: 'muse', opencode: 'opencode', antigravity: 'agy' };
const all = ['claude-code', 'codex', 'muse', 'opencode', 'antigravity'] as const;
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
  const first = id === 'codex' ? { item: { type: 'agentMessage', id: 'a', text: 'hello' } } : { text: 'hello', ...(id === 'opencode' && { thought: 'hm' }), ...(id === 'antigravity' && { usage: {} }) }; // it is told once something else is said
  const command = id === 'opencode' ? { tool: 'shell', input: { command: 'true' } } : { command: 'true' };
  const onHello = (say: (send: (text: string) => string | undefined) => void) => (send: (text: string) => string | undefined, e: RunEvent) => { if (e.type === 'text' && e.text === 'hello') say(send); };

  it('reaches the agent at its next step, in order, and is told of once it has answered', async () => {
    const ids: (string | undefined)[] = [];
    const run = await go(id, [first, { wait: 300, fold: true }, command], onHello((send) => { ids.push(send('one'), send('two')); }));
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
    const run = await go(id, [first, { wait: 300 }, command, { wait: 3000 }], (send, e) => {
      if (e.type === 'text' && e.text === 'hello') { sent = how === 'stop' ? send('x') : undefined; if (how === 'stop') { ac.abort(); then = send('y'); } }
      if (how !== 'stop' && e.type === 'tool_result') then = send('y');
    }, { signal: ac.signal, ...(how === 'defer' && { gate: () => ({ decision: 'defer' as const }) }), ...(how === 'limit' && { maxToolCalls: 1, prompt: JSON.stringify([first, command, command, { wait: 3000 }]) }) });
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

describe('a message to Antigravity', () => {
  const onHello = (say: (send: (text: string) => string | undefined) => void) => (send: (text: string) => string | undefined, e: RunEvent) => { if (e.type === 'text' && e.text === 'hello') say(send); };
  const hello = [{ text: 'hello' }, { usage: { inputTokens: 100 } }];
  afterEach(() => vi.unstubAllEnvs());

  it('that it refuses is unseen, and what the turn used is counted once', async () => {
    vi.stubEnv('FAKE_REFUSES', '1'); let sent: string | undefined;
    const run = await go('antigravity', [...hello, { wait: 300 }, { usage: { inputTokens: 150 } }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success', usage: { inputTokens: 150 }, unseen: [{ id: sent, inSession: false }] }); expect(run.seen).toEqual([]);
    expect(run.events).toContainEqual({ type: 'log', text: 'Antigravity did not take a message: not now' });
  });

  it('that it took is in the session when the run is stopped, and one that begins with / is no command', async () => {
    const ac = new AbortController(); let sent: string | undefined;
    const run = await go('antigravity', [...hello, { wait: 3000 }], onHello((send) => { sent = send('/plan x'); setTimeout(() => ac.abort(), 300); }), { signal: ac.signal });
    expect(run.done).toMatchObject({ status: 'stopped', unseen: [{ id: sent, inSession: true }] }); expect(run.wire).toContain('"\u200b/plan x"');
  });

  it('that is on its way at a stop is waited for, and then stopped too', async () => {
    const ac = new AbortController(); let sent: string | undefined;
    vi.stubEnv('FAKE_SLOW', '400'); const run = await go('antigravity', [...hello, { wait: 3000 }], onHello((send) => { sent = send('x'); setTimeout(() => ac.abort(), 50); }), { signal: ac.signal });
    expect(run.done).toMatchObject({ status: 'stopped', unseen: [{ id: sent, inSession: true }] });
    vi.stubEnv('FAKE_SLOW', '1500'); const late = new AbortController(); let at = 0;
    const slow = await go('antigravity', [...hello, { wait: 5000 }], onHello((send) => { send('x'); setTimeout(() => { at = Date.now(); late.abort(); }, 50); }), { signal: late.signal });
    expect(slow.done.status).toBe('stopped'); expect(Date.now() - at).toBeLessThan(4000); expect(slow.wire.split('session/cancel').length - 1).toBeGreaterThan(1);
    expect(slow.seen.length + (slow.done.unseen?.length ?? 0)).toBe(1);
  });

  it('that comes near the end of a turn keeps its place, whenever that is', async () => {
    vi.stubEnv('FAKE_SLOW', '40');
    await Promise.all([0, 40, 80, 120, 160, 200].map(async (ms) => {
      const ids: (string | undefined)[] = [];
      const run = await go('antigravity', [...hello, { wait: 150 }], onHello((send) => { setTimeout(() => { ids.push(send('one'), send('two')); }, ms); }));
      const sent = ids.filter(Boolean); expect(run.done.status).toBe('success'); expect(run.seen, String(ms)).toEqual(sent);
      if (sent.length) expect(run.text, String(ms)).toMatch(/one[^]*two/);
    }));
  });

  it('that waits as the turn fails is answered, and the failure is in the log', async () => {
    let sent: string | undefined; const run = await go('antigravity', [...hello, { wait: 300 }, { fail: 'broken' }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'error', error: 'broken', unseen: [{ id: sent, inSession: true }] });
  });

  it('on its way as its program ends does not keep the run open', async () => {
    vi.stubEnv('FAKE_SLOW', '2000'); let sent: string | undefined; const run = await go('antigravity', [...hello, { wait: 200 }, { exit: 3 }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'error', failure: { kind: 'exited' }, unseen: [{ id: sent, inSession: false }] });
  });

  it('that it refuses after the turn failed does not keep the run open', async () => {
    vi.stubEnv('FAKE_REFUSES', '1'); vi.stubEnv('FAKE_SLOW', '500'); let sent: string | undefined;
    const run = await go('antigravity', [...hello, { wait: 200 }, { fail: 'broken' }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'error', error: 'broken', unseen: [{ id: sent, inSession: false }] });
  });

  it('that it answers before it says that it took it is seen', async () => {
    vi.stubEnv('FAKE_LATE_ANSWER', '1'); let sent: string | undefined; const run = await go('antigravity', [...hello, { wait: 150, fold: true }, { wait: 600 }], onHello((send) => { sent = send('x'); }));
    expect(run.text).toContain('got x'); expect(run.done.status).toBe('success'); expect(run.seen).toEqual([sent]); expect(run.done.unseen).toBeUndefined();
  });

  it('that it took, but ended its turn without asking the model, is unseen and in the session', async () => {
    vi.stubEnv('FAKE_DEAF', '1'); let sent: string | undefined; const run = await go('antigravity', [...hello, { wait: 200 }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success', unseen: [{ id: sent, inSession: true }] }); expect(run.seen).toEqual([]);
  });

  it('is told of as soon as the model acts on it', async () => {
    let sent: string | undefined; const run = await go('antigravity', [...hello, { wait: 200, invoke: true }, { command: 'true' }, { wait: 300 }, { text: 'end' }], onHello((send) => { sent = send('x'); }));
    const at = run.events.findIndex((e) => e.type === 'message_seen' && e.id === sent); expect(at).toBeGreaterThan(-1); expect(at).toBeLessThan(run.events.findIndex((e) => e.type === 'tool_call'));
  });
});

describe('a message to OpenCode', () => {
  const onHello = (say: (send: (text: string) => string | undefined) => void) => (send: (text: string) => string | undefined, e: RunEvent) => { if (e.type === 'text' && e.text === 'hello') say(send); };
  const hello = [{ text: 'hello' }, { thought: 'hm' }];
  afterEach(() => vi.unstubAllEnvs());

  const fail = { type: 'x', message: 'broken' };

  it('that waits as a turn fails is answered in the next, and the failure is in the log', async () => {
    let sent: string | undefined;
    const run = await go('opencode', [...hello, { wait: 200, fail }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success' }); expect(run.done.error).toBeUndefined(); expect(run.seen).toEqual([sent]); expect(run.text).toContain('then x');
    expect(run.events).toContainEqual({ type: 'log', text: 'OpenCode failed, and goes on with a message: broken' });
  });

  it('that it is taking up as a turn fails is answered in the next', async () => {
    vi.stubEnv('FAKE_SLOW', '300'); let sent: string | undefined;
    const run = await go('opencode', [...hello, { wait: 150, fail }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success' }); expect(run.seen).toEqual([sent]); expect(run.text).toContain('then x');
  });

  it('that it is still taking up long after a stop begins no other turn', async () => {
    vi.stubEnv('FAKE_SLOW', '1300'); const ac = new AbortController();
    const run = await go('opencode', [...hello, { wait: 5000 }], onHello((send) => { send('x'); setTimeout(() => ac.abort(), 100); }), { signal: ac.signal });
    expect(run.done).toMatchObject({ status: 'stopped' }); expect(run.done.unseen).toHaveLength(1); expect(run.wire).toContain('"interrupted":true');
  });

  it.each([['never takes up', 'FAKE_DEAF', true], ['drops', 'FAKE_DROPS', false]] as const)('that it %s does not keep the run waiting forever', async (_, how, inSession) => {
    vi.stubEnv(how, '1'); let sent: string | undefined;
    const run = await go('opencode', [...hello, { wait: 200 }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success', unseen: [{ id: sent, inSession }] });
  });

  it('sent before the run is read does not keep it waiting when OpenCode refuses the prompt', async () => {
    vi.stubEnv('FAKE_REJECTS', '1'); let sent: string | undefined;
    const run = await go('opencode', hello, (send, e) => { if (e.type === 'session') sent = send('x'); });
    expect(run.done).toMatchObject({ status: 'error', error: 'prompt refused', unseen: [{ id: sent, inSession: false }] });
  });

  it('that waits as a later turn fails: what the next says is told once', async () => {
    vi.stubEnv('FAKE_SLOW', '300'); vi.stubEnv('FAKE_SLOW_FROM', '2');
    const run = await go('opencode', [...hello, { wait: 100 }], onHello((send) => { setTimeout(() => { send('fail'); send('x'); }, 85); }));
    expect(run.done).toMatchObject({ status: 'success' }); expect(run.seen).toHaveLength(2); expect(run.text.match(/then x/g)).toHaveLength(1);
  });

  it('that comes while it does nothing with the one before does not keep the run waiting forever either', { timeout: 15_000 }, async () => {
    vi.stubEnv('FAKE_DEAF', '1'); vi.stubEnv('FAKE_SLOW', '2500'); vi.stubEnv('FAKE_SLOW_FROM', '2'); const ids: (string | undefined)[] = [];
    const run = await go('opencode', [...hello, { wait: 200 }], onHello((send) => { ids.push(send('x')); setTimeout(() => ids.push(send('y')), 1500); }));
    expect(run.done).toMatchObject({ status: 'success', unseen: ids.map((id) => ({ id, inSession: true })) });
  });

  it('that comes as the answer reached its length begins another turn, however long that takes', async () => {
    vi.stubEnv('FAKE_SLOW', '2500'); let sent: string | undefined;
    const run = await go('opencode', [...hello, { wait: 100, stop: 'max_tokens' }], onHello((send) => { setTimeout(() => { sent = send('x'); }, 90); }));
    expect(run.done).toMatchObject({ status: 'success' }); expect(run.seen).toEqual([sent]);
  });

  it('that waits as a turn fails, when the next fails too, is an error with the reason of the last', async () => {
    const run = await go('opencode', [...hello, { wait: 200, fail }], onHello((send) => { send('fail'); }));
    expect(run.done).toMatchObject({ status: 'error', error: 'again' });
  });

  it.each([['a stop', { wait: 3000 }, 'stopped', ''], ['a failure after which it does nothing', { wait: 300, fail }, 'error', '1']] as const)('that it has not read by %s stays in the session, and no other is taken', async (_, last, status, deaf) => {
    if (deaf) vi.stubEnv('FAKE_DEAF', deaf);
    const ac = new AbortController(); let sent: string | undefined;
    const run = await go('opencode', [...hello, last], onHello((send) => { sent = send('x'); if (status === 'stopped') setTimeout(() => ac.abort(), 150); }), { signal: ac.signal });
    expect(run.done).toMatchObject({ status, unseen: [{ id: sent, inSession: true }] });
    expect(run.wire.match(/"added":"x"/g)).toHaveLength(1); expect(run.text).toBe('hello'); expect(run.run.send('y')).toBeUndefined();
  });

  it('that it read, but did not answer, is in the session and not told of as seen', async () => {
    vi.stubEnv('FAKE_SILENT', '1'); const ac = new AbortController(); let sent: string | undefined;
    const run = await go('opencode', [...hello, { wait: 150, fold: true }, { wait: 3000 }], onHello((send) => { sent = send('x'); setTimeout(() => ac.abort(), 400); }), { signal: ac.signal });
    expect(run.done).toMatchObject({ status: 'stopped', unseen: [{ id: sent, inSession: true }] }); expect(run.seen).toEqual([]);
  });

  it('that it refuses is said to be unseen, and why is in the log', async () => {
    vi.stubEnv('FAKE_REFUSES', '1'); let sent: string | undefined;
    const run = await go('opencode', [...hello, { wait: 300 }], onHello((send) => { sent = send('x'); }));
    expect(run.done).toMatchObject({ status: 'success', unseen: [{ id: sent, inSession: false }] });
    expect(run.events).toContainEqual({ type: 'log', text: 'OpenCode did not take a message: not now' });
  });

  it('while it waits for a subagent begins another turn, and the run still waits for both', async () => {
    let sent: string | undefined;
    const run = await go('opencode', [{ emits: ['session.execution.started', { sessionID: 'child' }] }, { text: 'hello' }, { later: [[600], ['session.execution.succeeded', { sessionID: 'child' }], ['session.inbox.enqueued', { inboxID: 'i', item: { payload: { metadata: { childID: 'child' } } } }], ['session.execution.started', {}], ['session.inbox.delivered', { inboxID: 'i' }], ['session.execution.succeeded', {}]] }], (send, e) => { if (e.type === 'log' && e.text.includes('background')) sent = send('x'); });
    expect(run.seen).toEqual([sent]); expect(run.text).toContain('then x'); expect(run.done.status).toBe('success');
  });

  it('at any moment near the end is told of exactly once', { timeout: 30_000 }, async () => {
    await Promise.all(Array.from({ length: 12 }, async (_, n) => {
      const ids: string[] = [];
      const run = await go('opencode', [...hello, { wait: 100 }], onHello((send) => { setTimeout(() => { for (const text of ['a', 'b']) { const id = send(text); if (id) ids.push(id); } }, 60 + n * 6); }));
      expect([...run.seen, ...(run.done.unseen ?? []).map(({ id }) => id)].sort()).toEqual([...ids].sort());
      expect(run.done.status).toBe('success'); expect(run.done.unseen).toBeUndefined();
    }));
  });
});

it('is refused for an agent that cannot be told anything while it works', () => {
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
