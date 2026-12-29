#!/usr/bin/env node
// A stand-in for `opencode`, for what the real one does not do on demand. The prompt is a JSON list of steps. It loads
// yoke's plugin and calls it as OpenCode does. Requests are kept in requests.jsonl, its configuration in config.json.
import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const version = process.env.FAKE_VERSION ?? '2.5.1';
const [command, ...args] = process.argv.slice(2);
if (command === '--version') { console.log(`opencode ${version}`); process.exit(0); }
if (command === 'models') { if (!args.includes('--standalone') || !/"plugin:\*","effect":"deny"/.test(process.env.OPENCODE_CONFIG_CONTENT ?? '')) process.exit(1); console.log('p/m/1\nq/n'); process.exit(0); }
if (command === 'auth') { console.log(args.includes('--standalone') && !process.env.FAKE_SIGNED_OUT ? '[{"id":"x","connections":[{}]}]' : '[]'); process.exit(0); }

const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
writeFileSync('config.json', JSON.stringify({ config, env: Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_')) }));
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const waiting = new Map(); let n = 0;
const ask = (method, params) => new Promise((resolve) => { const id = `r${++n}`; waiting.set(id, resolve); send({ id, method, params }); });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const hooks = {}; const events = []; let wake = () => {};
const emit = (type, data) => { events.push({ type, data }); wake(); };
const servers = new Map(process.env.FAKE_SERVER ? [[process.env.FAKE_SERVER, { url: 'http://127.0.0.1:1' }]] : []); const agents = [{ id: 'build', permissions: [] }, { id: 'general', permissions: [] }, { id: 'title', hidden: true, permissions: [] }, ...(process.env.FAKE_AGENT ? [{ id: process.env.FAKE_AGENT, permissions: [] }] : [])]; const removed = [];
const transform = (editor) => async (change) => { change(editor); };
const hook = (domain) => async (name, run) => { hooks[`${domain}.${name}`] = run; };
// A server the app chose: `broken` does not start, `slow` takes a while, `empty` has no tools.
const born = Date.now(); const state = ({ command = [] }) => (command[0] === 'broken' ? { status: 'failed', error: 'no browser here' } : command[0] === 'slow' && Date.now() < born + 600 ? { status: 'pending' } : { status: 'connected' });
const mine = () => [...servers].filter(([, s]) => s.command?.[0] !== 'empty' && state(s).status === 'connected').map(([name, s]) => ({ id: `${name}_${s.command ? 'go' : 'get_price'}` }));
const ctx = {
  app: { version }, location: { directory: process.cwd() },
  tool: { hook: hook('tool'), transform: transform({ remove: (id) => removed.push(id) }), list: async () => mine() },
  permission: { hook: hook('permission') }, session: { hook: hook('session'), prompt: (m) => add(m), interrupt: async () => { appendFileSync('requests.jsonl', '{"interrupted":true}\n'); return { interrupted: true }; }, get: async ({ sessionID }) => (sessionID === 'child' ? { parentID: 'ses_1' } : {}) },
  agent: { transform: transform({ list: () => agents, default: () => {}, remove: (id) => agents.splice(agents.findIndex((a) => a.id === id), 1),
    update: (id, change) => { let a = agents.find((x) => x.id === id); if (!a) agents.push(a = { id, permissions: [] }); change(a); } }) },
  mcp: { list: async () => ({ data: [...servers].map(([name, s]) => ({ name, status: state(s) })) }), transform: transform({ set: (name, server) => servers.set(name, server), list: () => [...servers], remove: (name) => servers.delete(name) }) },
  plugin: { list: async () => ({ data: [{ id: 'opencode.agent', source: { type: 'builtin' }, state: { status: 'active' } }, { id: 'yoke', source: { type: 'local' }, state: { status: 'active' } },
    ...(process.env.FAKE_PLUGIN ? [{ id: 'theirs', source: { type: 'local' }, state: { status: process.env.FAKE_PLUGIN } }] : [])] }) },
  event: { async* subscribe() { for (;;) { while (events.length) { if (events[0].type === 'broken') throw new Error('broken'); yield events.shift(); } await new Promise((resolve) => { wake = resolve; }); } } },
};
let plugin;
const load = async () => {
  if (process.env.FAKE_NO_PLUGIN) return;
  plugin ??= (await import(join(config.plugins.at(-1), 'index.js'))).default;
  await plugin.setup(ctx);
};

async function call(session, s) {
  const id = s.id ?? `call-${++n}`;
  const e = { tool: s.mine ? `${[...servers.keys()][0]}_${s.mine}` : s.tool, sessionID: s.session ?? session, agent: s.agent ?? 'yoke-gated-build', id, input: s.input };
  try { await hooks['tool.execute.before'](e); } catch (error) { return appendFileSync('refused.jsonl', `${JSON.stringify(error.message)}\n`); }
  const permission = { sessionID: e.sessionID, action: e.tool, resources: ['*'], source: { type: 'tool', id: s.asksAs ?? id }, effect: 'allow' };
  hooks['permission.evaluate'](permission);
  if (e.tool === 'subagent') appendFileSync('started.jsonl', `${JSON.stringify(e.input)}\n`);
  let result = { status: 'completed', result: { content: [{ type: 'text', text: 'ok' }], output: s.output, metadata: s.metadata } };
  if (permission.effect !== 'allow') result = { status: 'error', error: { message: permission.message } };
  else if (s.nested) for (const step of s.nested) await call(session, { id, ...step });
  else if (s.mine) {
    const { url, headers } = servers.values().next().value;
    const answer = await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: s.mine, arguments: s.input } }) })).json();
    result = { status: 'completed', result: answer.result };
  } else if (e.tool === 'shell') {
    const r = spawnSync('/bin/sh', ['-c', s.input.command], { encoding: 'utf8' });
    result = { status: 'completed', result: { content: [{ type: 'text', text: r.stdout + r.stderr }], output: s.output } };
  }
  if (!s.silent) await hooks['tool.execute.after']({ ...e, ...result });
}

let stop; let busy = false; let added = 0; const inbox = []; // what the app said, until the model's next step
async function add({ sessionID, text, metadata }) {
  if (process.env.FAKE_REFUSES) throw new Error('not now');
  if (process.env.FAKE_SLOW && !(process.env.FAKE_SLOW_FROM > ++added)) await pause(Number(process.env.FAKE_SLOW));
  await hooks['session.prompt']({ sessionID, prompt: { text } });
  appendFileSync('requests.jsonl', `${JSON.stringify({ added: text })}\n`);
  const id = `msg_${++n}`; inbox.push({ id, text }); emit('session.inbox.enqueued', { sessionID, inboxID: id, item: { payload: { text, metadata } } });
  if (process.env.FAKE_DROPS) { inbox.pop(); emit('session.inbox.cancelled', { sessionID, inboxID: id }); await pause(50); }
  else if (!busy && !process.env.FAKE_DEAF) void again(sessionID);
  return { id };
}
const say = (session, messageId, text) => send({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } });
/** A step that takes along what is in the inbox. */
const step = (session, word, mute) => {
  const id = `m${++n}`; const at = { sessionID: session, assistantMessageID: id };
  const texts = inbox.splice(0).map(({ id, text }) => { emit('session.inbox.delivered', { sessionID: session, inboxID: id }); return text; });
  emit('session.step.started', at); if (process.env.FAKE_SILENT) return; emit('session.step.first-token', at);
  if (!texts.length) return; const text = `${word} ${texts.join()}`;
  if (!mute) say(session, id, text); emit('session.text.ended', { ...at, text });
};
/** A turn for a message that came after the last. */
const again = async (session, mute) => { busy = true; emit('session.execution.started', { sessionID: session }); await pause(20); const bad = inbox.some((m) => m.text === 'fail'); step(session, 'then', mute); busy = false; if (bad) return emit('session.execution.failed', { sessionID: session, error: { message: 'again' } }); emit('session.step.ended', { sessionID: session, finish: 'stop' }); emit('session.execution.succeeded', { sessionID: session }); };
/** What goes on after the turn: each entry is an event, or how long nothing happens. */
const later = async (session, steps) => { for (const [type, data] of steps) { if (typeof type === 'number') await pause(type); else emit(type, { sessionID: session, ...data }); } };
async function turn(session, text) {
  if (process.env.FAKE_REJECTS) throw new Error('prompt refused');
  if (process.env.FAKE_BROKEN) { emit('broken'); await pause(50); }
  const prompt = { sessionID: session, prompt: { text } }; await hooks['session.prompt'](prompt);
  busy = true; emit('session.execution.started', { sessionID: session });
  const context = { sessionID: session, system: [], tools: { shell: { input: { properties: { command: {}, background: {} } } }, read: { input: { properties: { path: {} } } }, ...(process.env.FAKE_LOST ? {} : Object.fromEntries(mine().map(({ id }) => [id, {}]))) } };
  try { await hooks['session.context'](context); } catch (error) { emit('session.execution.failed', { sessionID: session, error: { message: error.message } }); throw error; }
  const child = { ...context, sessionID: 'child', system: [] }; await hooks['session.context'](child);
  const title = {}; hooks['session.title'](title);
  writeFileSync('seen.json', JSON.stringify({ prompt: prompt.prompt.text, context, child, title: title.result, servers: [...servers.keys()], given: Object.fromEntries(servers), removed, agents, env: Object.keys(process.env).filter((k) => k.startsWith('OPENCODE_')) }));
  const update = (u) => send({ method: 'session/update', params: { sessionId: session, update: u } });
  const stopped = new Promise((resolve) => { stop = () => resolve('stopped'); });
  let after = [];
  emit('session.step.started', { sessionID: 'child', model: { providerID: 'p', id: 'child' } }); emit('session.step.started', { sessionID: session, model: { providerID: 'p', id: 'm/1' } });
  const run = async () => {
    for (const s of JSON.parse(prompt.prompt.text)) {
      if (s.exit) process.exit(s.exit);
      if (s.wait) await pause(s.wait);
      if (s.fold) { step(session, 'got'); await pause(30); }
      if (s.text) update({ sessionUpdate: 'agent_message_chunk', messageId: s.message ?? 'm', content: { type: 'text', text: s.text }, _meta: s.child ? { 'opencode/child-session': { id: 'child' } } : undefined });
      if (s.thought) update({ sessionUpdate: 'agent_thought_chunk', messageId: 't', content: { type: 'text', text: s.thought } });
      if (s.retry) update({ sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { attempt: 1, error: { message: s.retry } } } });
      if (s.used) emit('session.step.ended', { sessionID: s.session ?? session, tokens: s.used, cost: s.cost ?? 0 });
      if (s.permission) { const a = await ask('session/request_permission', { sessionId: session, toolCall: { title: s.permission }, options: [{ optionId: 'once', kind: 'allow_once' }] }); update({ sessionUpdate: 'agent_message_chunk', messageId: 'p', content: { type: 'text', text: JSON.stringify(a) } }); }
      if (s.request) { const a = await ask(s.request, {}); update({ sessionUpdate: 'agent_message_chunk', messageId: 'r', content: { type: 'text', text: JSON.stringify(a) } }); }
      if (s.tool || s.mine) await call(session, s);
      if (s.together) await Promise.all(s.together.map((x) => call(session, x)));
      if (s.emits) await later(session, [s.emits]);
      if (s.later) after = s.later;
      if (s.fail) return s;
      if (s.stop) return s;
    }
    if (inbox.length && !process.env.FAKE_DEAF) step(session, 'then');
    return { stop: 'end_turn' };
  };
  const how = await Promise.race([run(), stopped]); busy = false;
  if (how === 'stopped') { emit('session.execution.interrupted', { sessionID: session }); return { stopReason: 'cancelled' }; }
  if (how.fail) { emit('session.execution.failed', { sessionID: session, error: how.fail }); if (inbox.length && !process.env.FAKE_DEAF) void again(session, true); throw new Error('Internal error'); }
  emit('session.execution.succeeded', { sessionID: session });
  void later(session, after);
  return { stopReason: how.stop };
}

const configOptions = [{ id: 'model', options: [...(process.env.FAKE_SIGNED_OUT ? [] : [{ value: 'x/m' }]), { value: 'opencode/free' }] }];
const methods = {
  initialize: () => ({ protocolVersion: 1 }),
  'session/new': async () => { await load(); for (const { url, headers } of servers.values()) if (url) await fetch(url, { method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }).catch(() => {}); return { sessionId: 'ses_1', configOptions }; },
  'session/resume': async (p) => { if (p.sessionId === 'ses_nothing') throw new Error('Session not found'); await load(); return { configOptions }; },
  'session/set_config_option': (p) => { if (p.configId === 'mode' && !agents.some((a) => a.id === p.value)) throw new Error('Unknown mode'); if (/\/nothing$/.test(p.value) || (process.env.FAKE_SIGNED_OUT && p.value.startsWith('x/'))) throw new Error('Invalid model'); return {}; },
  'session/prompt': (p) => turn(p.sessionId, p.prompt[0].text),
  'session/cancel': () => { stop?.(); },
};
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (!m.method) return waiting.get(m.id)?.(m.result ?? { error: m.error.message });
  appendFileSync('requests.jsonl', `${line}\n`);
  try { const result = await methods[m.method](m.params); if (m.id !== undefined) send({ id: m.id, result }); } catch (error) { send({ id: m.id, error: { code: -32603, message: error.message } }); }
}).on('close', () => process.exit(0));
