// Messages to an agent while it works, with the real agents and a model that is a script: no account, no tokens.
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent, RunOptions } from '../../src/index.js';
import { folder, price, until } from '../scenarios.js';
import { scripted, shell, type Script, type Scripted } from './script.js';

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });
const times = (text: string, word: string) => text.split(word).length - 1;

describe.each<Scripted>(['codex', 'claude-code', 'muse', 'opencode'])('a message to the real %s', { timeout: 60_000, concurrent: false }, (id) => {
  async function setup(script: Script) {
    const agent = await scripted(id, script); closes.push(agent.close); const cwd = folder();
    const go = async (on: (e: RunEvent, send: (t: string) => string | undefined) => void = () => {}, options: Partial<RunOptions> = {}) => {
      const run = agent.make().run({ cwd, gate: () => ({ decision: 'allow' }), prompt: 'go', ...options }); const events: RunEvent[] = []; const ids: (string | undefined)[] = [];
      for await (const e of run) { events.push(e); on(e, (t) => { const sent = run.send(t); ids.push(sent); return sent; }); }
      const done = events.at(-1)!; if (done.type !== 'done') throw new Error('no done');
      return { done, ids, events, seen: events.flatMap((e) => (e.type === 'message_seen' ? [e.id] : [])), session: events.flatMap((e) => (e.type === 'session' ? [e.id] : []))[0], text: events.flatMap((e) => (e.type === 'text' ? [e.text] : [])) };
    };
    return { ...agent, go, cwd };
  }
  const later = (ms: number, fn: () => void) => { setTimeout(fn, ms); };

  it('sent during a command: reaches it with the result, in order, in a new session and in one that goes on', async () => {
    const a = await setup(({ n }) => (n % 2 ? { say: 'ok' } : shell(id, 'sleep 1.5')));
    let session: string | undefined;
    for (const [one, two] of [['alpha', 'bravo'], ['gamma', 'dingo']] as const) {
      const run = await a.go((e, send) => { if (e.type === 'tool_call') later(500, () => { send(one); send(two); }); }, { session });
      expect(run.done, JSON.stringify(run.events)).toMatchObject({ status: 'success' }); expect(run.done.unseen).toBeUndefined();
      expect(run.seen).toEqual(run.ids); expect(run.seen).toHaveLength(2);
      const { said } = a.asked.at(-1)!; expect(said.indexOf(one)).toBeGreaterThan(-1); expect(said.indexOf(two)).toBeGreaterThan(said.indexOf(one));
      session = run.session;
    }
    expect(a.asked).toHaveLength(4);
  });

  it('sent while a tool of the app waits: reaches it once that has ended', async () => {
    const a = await setup(({ n, tools }) => (n ? {} : { tool: tools.find((t) => t.endsWith('get_price'))!, input: { product: 'mug' } }));
    let sent: string | undefined;
    const tool = { ...price(), run: async () => { await new Promise((r) => later(500, () => r(0))); return '$1'; } };
    const run = await a.go((e, send) => { if (e.type === 'tool_call') sent = send('alpha'); }, { tools: [tool] });
    expect(run.done.status, JSON.stringify(run.events)).toBe('success'); expect(run.seen).toEqual([sent]); expect(a.asked).toHaveLength(2); expect(a.asked[1]!.said).toContain('alpha');
  });

  it('sent with the prompt, or as it says its last words: is answered in the same run', async () => {
    const a = await setup(({ n }) => ({ say: `answer ${n}`, wait: n ? 0 : 1500 }));
    const run = await a.go((e, send) => { if (e.type === 'session') later(800, () => send('alpha')); });
    expect(run.done.status).toBe('success'); expect(run.seen).toEqual(run.ids); expect(run.text.at(-1)).toBe('answer 1'); expect(a.asked[1]!.said).toContain('alpha');
    const early = await a.go((e, send) => { if (e.type === 'session') send('bravo'); });
    expect(early.done.status).toBe('success'); expect(early.seen).toEqual(early.ids); expect(times(a.asked.at(-1)!.said, 'bravo')).toBe(1);
  });

  // OpenCode keeps it, and gives it to the model along with the next prompt.
  it(`that it did not get before it was stopped is ${id === 'opencode' ? 'given with the next prompt' : 'not in the session'}`, async () => {
    const a = await setup(({ said }) => (said.includes('zulu') ? {} : shell(id, 'sleep 5')));
    const ac = new AbortController();
    const stopped = await a.go((e, send) => { if (e.type === 'tool_call') later(500, () => { send('alpha'); later(300, () => ac.abort()); }); }, { signal: ac.signal });
    expect(stopped.done).toMatchObject({ status: 'stopped', unseen: [{ id: stopped.ids[0], inSession: id === 'opencode' }] });
    const asked = a.asked.length; expect((await a.go(undefined, { session: stopped.session, prompt: 'zulu' })).done.status).toBe('success');
    expect(a.asked).toHaveLength(asked + 1); expect(times(a.asked.at(-1)!.said, 'alpha')).toBe(id === 'opencode' ? 1 : 0);
  });

  it('sent just before a stop, at any moment, does not hold the stop up', async () => {
    const a = await setup(() => ({ wait: 3000 }));
    for (const [ms, says] of [[0, true], [0, false], [5, true], [20, true], [60, true], [60, false]] as const) {
      const ac = new AbortController(); let at = 0;
      const run = await a.go((e, send) => { if (e.type === 'session') later(ms, () => { if (says) send('alpha'); at = Date.now(); ac.abort(); }); }, { signal: ac.signal });
      expect(run.done.status).toBe('stopped'); expect(Date.now() - at, `${ms} ${says}`).toBeLessThan(3500);
      expect(run.done.unseen?.length ?? 0).toBe(says ? 1 : 0);
    }
  });

  // The refusal reaches it just before it is interrupted, and may take the message along.
  it('sent while a person is asked: what is said of it as the run pauses is what the session then has', async () => {
    const a = await setup(({ said }) => (said.includes('zulu') ? {} : shell(id, 'sleep 5')));
    const paused = await a.go((e, send) => { if (e.type === 'tool_call') send('alpha'); }, { gate: async () => { await new Promise((r) => later(500, () => r(0))); return { decision: 'defer' }; } });
    expect(paused.done.status).toBe('waiting_approval');
    const kept = paused.seen.includes(paused.ids[0]!) || paused.done.unseen?.[0]?.inSession === true;
    expect(paused.seen.length + (paused.done.unseen?.length ?? 0)).toBe(1);
    await a.go(undefined, { session: paused.session, prompt: 'zulu' });
    expect(times(a.asked.at(-1)!.said, 'alpha')).toBe(kept ? 1 : 0);
  });

  it('that it got, but did not answer before it was stopped, is in the session, once', async () => {
    const a = await setup(({ n, said }) => (said.includes('zulu') ? {} : n ? { hang: true } : shell(id, 'sleep 1')));
    const ac = new AbortController();
    const run = await a.go((e, send) => { if (e.type === 'tool_call') later(300, () => send('alpha')); if (e.type === 'tool_result') later(700, () => ac.abort()); }, { signal: ac.signal });
    expect(run.done).toMatchObject({ status: 'stopped', unseen: [{ id: run.ids[0], inSession: true }] });
    await a.go(undefined, { session: run.session, prompt: 'zulu' });
    expect(times(a.asked.at(-1)!.said, 'alpha')).toBe(1);
  });

  it.runIf(id === 'muse')('that waits as the turn fails is not in the session, nor run in the next', async () => {
    const a = await setup(({ n, said }) => (said.includes('zulu') ? {} : n ? { fail: true } : { wait: 1500, fail: true }));
    const run = await a.go((e, send) => { if (e.type === 'session') later(700, () => send('alpha')); });
    expect(run.done, JSON.stringify(run.events)).toMatchObject({ status: 'error', unseen: [{ id: run.ids[0], inSession: false }] });
    await a.go(undefined, { session: run.session, prompt: 'zulu' }); expect(a.asked.at(-1)!.said).not.toContain('alpha');
  });

  it.runIf(id === 'muse').each([true, false])('that waits as the app is killed does not keep the next run from its prompt, or from its end (answered: %s)', async (well) => {
    const a = await setup(({ said }) => (said.includes('zulu') ? { say: 'zulu it is' } : said.includes('alpha') ? well ? { say: 'alpha it is' } : { fail: true } : shell(id, 'sleep 20')));
    const app = join(a.cwd, 'app.ts');
    writeFileSync(app, `import { runner } from ${JSON.stringify(new URL('../../dist/index.js', import.meta.url).href)};\nconst run = runner('muse', { env: ${JSON.stringify(a.env)} }).run({ cwd: ${JSON.stringify(a.cwd)}, gate: 'ungated', prompt: 'go' });\nfor await (const e of run) { if (e.type === 'session') console.log(e.id); if (e.type === 'tool_call') setTimeout(() => { run.send('alpha'); setTimeout(() => console.log('sent'), 500); }, 500); }\n`);
    const child = spawn(process.execPath, [app]); let out = ''; child.stdout.on('data', (d) => { out += d; });
    await until(() => out.includes('sent'), 20_000); child.kill('SIGKILL'); await new Promise((r) => later(4000, () => r(0)));
    const run = await a.go(undefined, { session: out.split('\n')[0], prompt: 'zulu' });
    if (well) { expect(run.done.status, JSON.stringify(run.events)).toBe('success'); expect(run.text.at(-1)).toBe('zulu it is'); return; }
    expect(run.done.status).toBe('error'); // and its prompt does not wait for the next one either
    const last = await a.go(undefined, { session: out.split('\n')[0], prompt: 'zulu again' }); expect(last.done.status).toBe('success'); expect(times(a.asked.at(-1)!.said, 'zulu')).toBe(1);
  });

  it.runIf(id === 'opencode').each([true, false])('that waits as the turn fails is answered in the next turn of the same run, or fails with it (answered: %s)', async (well) => {
    const a = await setup(({ n, said }) => (said.includes('zulu') ? {} : n === 0 ? { wait: 1500, fail: true } : well ? { say: 'alpha it is' } : { fail: true }));
    const run = await a.go((e, send) => { if (e.type === 'session') later(700, () => send('alpha')); });
    if (well) { expect(run.done, JSON.stringify(run.events)).toMatchObject({ status: 'success' }); expect(run.seen).toEqual(run.ids); expect(run.text).toEqual(['alpha it is']); }
    else expect(run.done, JSON.stringify(run.events)).toMatchObject({ status: 'error', unseen: [{ id: run.ids[0], inSession: true }] });
    await a.go(undefined, { session: run.session, prompt: 'zulu' }); expect(a.asked).toHaveLength(3); expect(times(a.asked.at(-1)!.said, '"alpha"')).toBe(1);
  });

  it.runIf(id === 'opencode')('that waits as a later turn fails: each answer is told once', async () => {
    const a = await setup(({ n }) => (n === 0 ? { say: 'first', wait: 300 } : n === 1 ? { wait: 1200, fail: true } : { say: 'third' }));
    const run = await a.go((e, send) => { if (e.type === 'session') { later(200, () => send('alpha')); later(1100, () => send('bravo')); } });
    expect(run.done, JSON.stringify(run.events)).toMatchObject({ status: 'success' }); expect(run.text).toEqual(['first', 'third']); expect(run.seen).toHaveLength(2);
  });

  it.runIf(id === 'opencode')('that waits as the app is killed is given along with the next prompt', async () => {
    const a = await setup(({ said }) => (said.includes('zulu') ? { say: 'zulu it is' } : shell(id, 'sleep 20')));
    const app = join(a.cwd, 'app.ts');
    writeFileSync(app, `import { runner } from ${JSON.stringify(new URL('../../dist/index.js', import.meta.url).href)};\nconst run = runner('opencode', { env: ${JSON.stringify(a.env)} }).run({ cwd: ${JSON.stringify(a.cwd)}, gate: 'ungated', prompt: 'kilo' });\nfor await (const e of run) { if (e.type === 'session') console.log(e.id); if (e.type === 'tool_call') setTimeout(() => { run.send('alpha'); setTimeout(() => console.log('sent'), 500); }, 500); }\n`);
    const child = spawn(process.execPath, [app]); let out = ''; child.stdout.on('data', (d) => { out += d; });
    await until(() => out.includes('sent'), 20_000); child.kill('SIGKILL'); await new Promise((r) => later(3000, () => r(0)));
    const asked = a.asked.length; const after = await a.go(undefined, { session: out.split('\n')[0], prompt: 'zulu' });
    expect(after.done.status, JSON.stringify(after.events)).toBe('success'); expect(after.text).toEqual(['zulu it is']);
    expect(a.asked).toHaveLength(asked + 1); expect(times(a.asked.at(-1)!.said, 'alpha')).toBe(1);
  });

  it('asks the gate about what it does because of one', async () => {
    const a = await setup(({ n, said }) => (n === 0 ? shell(id, 'sleep 1') : n === 1 && said.includes('alpha') ? shell(id, 'touch made.txt') : {})); const calls: string[] = [];
    const run = await a.go((e, send) => { if (e.type === 'tool_call' && !calls.includes('sent')) { calls.push('sent'); later(300, () => send('alpha')); } }, { gate: (call) => { const text = JSON.stringify(call.input); calls.push(text); return text.includes('made') ? { decision: 'deny', reason: 'no' } : { decision: 'allow' }; } });
    expect(run.done.status).toBe('success'); expect(run.seen).toEqual(run.ids);
    expect(calls.some((c) => c.includes('touch made.txt'))).toBe(true); expect(existsSync(join(a.cwd, 'made.txt'))).toBe(false);
  });

  it('is only words: no command, and no file read without the gate', async () => {
    const a = await setup(({ n }) => (n ? {} : shell(id, 'sleep 1.5')));
    const run = await a.go((e, send) => { if (e.type === 'tool_call') later(300, () => { send('/usage'); send(`@${join(a.cwd, 'secret.txt')} what is in it?`); send('!touch made.txt'); }); });
    expect(run.seen).toEqual(run.ids); const { said } = a.asked.at(-1)!;
    expect(said).toContain('/usage'); expect(said).toContain('!touch made.txt'); expect(said).not.toContain('7341');
  });
});
