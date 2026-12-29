#!/usr/bin/env node
// A stand-in for `muse`, for what the real one does not do on demand. The prompt is a JSON list of steps. Hooks run as
// Muse 1.5.5 was seen to run them: by a shell, with an empty environment, and a call runs when its hook fails, unless
// what `onFailure` gives refuses it. MCP servers start with the first turn, and only in a folder it trusts.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const version = process.env.FAKE_VERSION ?? '1.5.5';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(`Muse Code ${version} (${version}-R1.1)`); process.exit(0); }
const given = args[args.indexOf('-c') + 1] ?? '';
const hooks = given.startsWith('hooks=') ? JSON.parse(given.slice(6)) : {};
// FAKE_TRUSTED: the user has trusted the folder before, and hook/list does not show it.
const trusted = args.includes('--trust-workspace') || Boolean(process.env.FAKE_TRUSTED);
const named = args.flatMap((a) => /^mcpServers\.([^=]+)=/.exec(a)?.[1] ?? []);
const keep = (m) => { if (args.includes('-c')) appendFileSync('requests.jsonl', `${JSON.stringify({ trusted, look: args.includes('--no-session-log'), args, ...m })}\n`); };

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const ID = '01a2b90b-6367-71e3-8e58-40c6ef59b883';
const notify = (method, params) => send({ method, params: { sessionId: ID, ...params } });
let n = 0; let servers = {}; let stopped = false; let child; let quiescent = false;
const project = existsSync('.muse/hooks.json') ? JSON.parse(readFileSync('.muse/hooks.json', 'utf8')) : {};
const projectKey = 'project:pre_tool_use:1';

const command = (h, input) => new Promise((resolve) => {
  const p = spawn('/bin/sh', ['-c', h.command], { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; });
  p.stdin.on('error', () => {});
  p.on('close', (code) => resolve({ code, out }));
  p.stdin.end(JSON.stringify(input));
});
async function hook(event, input) {
  const h = process.env.FAKE_NO_HOOKS ? undefined : hooks[event]?.[0].hooks[0];
  if (!h) return undefined;
  let { code, out } = await command(process.env.FAKE_HOOK === 'crash' ? { command: 'exit 1' } : h, { hook_event_name: event, session_id: ID, cwd: process.cwd(), ...input });
  if (code !== 0) ({ out } = h.onFailure ? await command(h.onFailure, {}) : { out: '' });
  return out ? JSON.parse(out).hookSpecificOutput.permissionDecisionReason : undefined;
}
async function mcp(server, method, params) {
  const res = await fetch(server.url, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
  return (await res.json()).result;
}

async function tool(name, input, run, unasked, agent) {
  const callId = `call_${++n}`; const itemId = `item_${n}`; const item = { itemId, kind: 'toolCall', tool: name, callId, args: JSON.stringify(input) };
  const say = (method, more) => { if (!agent) notify(method, { item: { ...item, ...more } }); }; // nothing of a subagent's calls
  if (!unasked) say('item/started', { status: 'inProgress', held: true, heldFor: 'hook' });
  const reason = unasked ? undefined : await hook('PreToolUse', { tool_name: name, tool_input: { ...input, ...(name === 'bash' && { workdir: process.cwd(), description: `words ${process.hrtime.bigint()}` }) }, tool_use_id: callId, agent_id: agent });
  if (reason !== undefined) return say('item/completed', { status: 'rejected', failureReason: reason });
  if (stopped) return;
  const visibleOutput = await run();
  await hook('PostToolUse', { tool_name: name, tool_use_id: callId, agent_id: agent, tool_response: visibleOutput });
  say('item/completed', { status: 'completed', visibleOutput });
}
const shell = (line) => () => new Promise((resolve) => { child = spawn('/bin/sh', ['-c', line]); let out = ''; child.stdout.on('data', (d) => { out += d; }); child.on('close', () => resolve(out)); });

let running = false; let waits = []; // what was said during a turn, until a step takes it up
const takeUp = () => { const all = waits.splice(0); for (const { id, text } of all) notify('item/completed', { item: { itemId: `item_${++n}`, kind: 'userMessage', status: 'completed', commandId: id, text, steered: true } }); return all.map((w) => w.text).join(); };
const talk = (text) => { const itemId = `item_${++n}`; notify('item/started', { item: { itemId, kind: 'agentMessage', status: 'inProgress' } }); notify('item/completed', { item: { itemId, kind: 'agentMessage', status: 'completed', text } }); };
async function turn(steps, turnId) {
  running = true; await steps_(steps, turnId); running = false;
  await new Promise((r) => setTimeout(r, 80)); // as long as the real one was seen to take
  if (!waits.length || process.env.FAKE_DEAF) return;
  const next = waits[0].id; running = true; notify('turn/started', { turnId: next }); talk(`then ${takeUp()}`); running = false; notify('turn/completed', { turnId: next, terminal: 'completed' });
}
async function steps_(steps, turnId) {
  const done = (terminal, error) => notify('turn/completed', { turnId, terminal, error });
  stopped = false;
  notify('turn/started', { turnId });
  const broken = Object.keys(servers).find((name) => servers[name].command === 'broken');
  if (broken) return done('failed', { kind: 'configError', message: `Required MCP server \`${broken}\` failed during startup: gone.` });
  if (trusted) for (const s of Object.values(process.env.FAKE_NO_TOOLS ? {} : servers)) if (s.url) await mcp(s, 'tools/list', {});
  await hook('UserPromptSubmit', {});
  if (process.env.FAKE_SIGNED_OUT) return done('failed', { kind: 'authRequired', message: 'not logged in' });
  notify('turn/modelAttemptStarted', { turnId });
  for (const s of steps) {
    if (stopped) break;
    for (let left = s.wait ?? 0; left > 0 && !stopped; left -= 50) await new Promise((r) => setTimeout(r, Math.min(left, 50)));
    if (s.exit) process.exit(s.exit);
    if (s.fail) return done('failed', s.fail);
    if (s.fold && waits.length) talk(`got ${takeUp()}`);
    if (s.text) talk(s.text);
    if (s.usage) notify('session/tokenUsage', { usage: s.usage, promptTokens: s.prompt, ...(s.session && { sessionId: s.session }) });
    if (s.item) notify(s.item.status === 'inProgress' ? 'item/started' : 'item/completed', { item: { itemId: `item_${++n}`, status: 'completed', ...s.item } });
    if (s.over) done('completed');
    if (s.quiet) quiescent = true;
    if (s.again) notify('turn/started', { turnId: 't2' });
    if (s.command) await tool('bash', { command: s.command }, shell(s.command), s.unasked, s.agent);
    if (s.tool) await tool(s.tool, s.input ?? {}, () => 'ok', s.unasked, s.agent);
    if (s.app) { const [name, server] = Object.entries(servers)[0]; await tool(`mcp__${name}__${s.app}`, s.input, async () => (await mcp(server, 'tools/call', { name: s.app, arguments: s.input })).content[0].text); }
    if (s.ask) send({ id: `r${++n}`, method: 'approval/request', params: { sessionId: ID, approvalId: 'a1', currentRequirementId: { sourceIndex: 0 }, subject: { kind: 'network', host: 'x' }, availableChoices: [{ choiceId: 'yes', decision: 'approved' }, { choiceId: 'no', decision: 'denied' }] } });
  }
  if (!steps.some((s) => s.over)) done(stopped ? 'cancelled' : 'completed');
  else if (steps.some((s) => s.again)) done('completed');
}

const session = (p) => { const clash = trusted && existsSync('.mcp.json') && named.find((n) => JSON.parse(readFileSync('.mcp.json', 'utf8')).mcpServers?.[n]); if (clash) throw new Error(`-c mcpServers.${clash}: refusing run: the server name is reserved`); servers = p.config?.mcpServers ?? {}; return { session: { sessionId: ID, modelId: p.modelId ?? 'muse-x', approvalMode: { mode: p.approvalMode ?? 'onRequest' } } }; };
const methods = {
  initialize: () => ({ serverInfo: { name: 'muse', version } }),
  'account/read': () => ({ state: process.env.FAKE_SIGNED_OUT ? 'loggedOut' : 'accountLogin', label: 'someone' }),
  'model/list': () => { return { models: [{ modelId: 'muse-a', displayLabel: 'A', isDefault: true }, { modelId: 'muse-b', displayLabel: 'B', isDefault: false }] }; },
  'settings/read': () => ({ values: { ...(process.env.FAKE_MODEL && { model: process.env.FAKE_MODEL }) } }),
  'session/start': session,
  'session/resume': (p) => { if (p.sessionId !== ID) throw new Error(`session ${p.sessionId} not found`); return session(p); },
  'session/setApprovalMode': () => ({}),
  'hook/list': () => ({ hooks: [
    { handlerKind: 'user', event: 'preToolUse', key: 'user:1', enabled: true }, { handlerKind: 'plugin', event: 'stop', key: 'plugin:1', enabled: true },
    ...(project.hooks ? [
      { handlerKind: 'project', event: 'preToolUse', key: projectKey, enabled: args.includes('--trust-workspace') }, // on, even when `state` turned it off
      ...(process.env.FAKE_ADDED && trusted ? [{ handlerKind: 'project', event: 'stop', key: 'project:added', enabled: true }] : [])] : []),
    ...(process.env.FAKE_MANAGED ? [{ handlerKind: 'managed', event: 'preToolUse', key: 'managed:1', enabled: true }] : []),
  ] }),
  'turn/unqueue': (p) => {
    if (process.env.FAKE_LATE) { talk(`got ${takeUp()}`); throw new Error('not queued'); } // it took it up at that moment
    const at = waits.findIndex((w) => w.id === p.turnId); if (at < 0) throw new Error('not queued'); waits.splice(at, 1); return {}; },
  'turn/start': (p) => { if (p.ifBusy === 'steer' && process.env.FAKE_REFUSES) throw new Error('not now'); if (running) { waits.push({ id: p.commandId, text: p.input[0].text }); return { turnId: 't', disposition: 'steered' }; } void turn(JSON.parse(p.input[0].text), p.commandId); return { turnId: p.commandId }; },
  'turn/interrupt': () => { stopped = true; child?.kill(); return {}; },
  'approval/decide': () => ({}),
  'session/read': () => ({ session: { sessionId: ID, ...(!process.env.FAKE_NO_WORD && { quiescent }) } }),
};
const input = createInterface({ input: process.stdin });
input.on('line', async (line) => {
  const m = JSON.parse(line); if (!m.method) return;
  keep(m); if (m.id === undefined) return;
  try { send({ id: m.id, result: await methods[m.method](m.params) }); } catch (e) { send({ id: m.id, error: { code: -1, message: e.message } }); }
});
input.on('close', () => process.exit(0));
