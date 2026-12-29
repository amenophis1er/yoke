#!/usr/bin/env node
// A stand-in for `agy`, for what the real one does not do on demand. The prompt is a JSON list of steps. Hooks run as
// Antigravity 1.6.5 was seen to run them: by a shell, in the folder of their file, one after the other; a refusal wins, one
// that asks makes it ask over ACP, and one that fails counts for nothing. A prompt that comes during a turn is taken into it,
// and the one before is answered at once.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const env = process.env; const version = env.FAKE_VERSION ?? '1.6.5';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(version); process.exit(0); }
if (args[0] === 'login') { console.log(env.FAKE_SIGNED_OUT ? 'Error: not signed in' : 'Signed in as someone@example.com'); process.exit(env.FAKE_SIGNED_OUT ? 1 : 0); }
if (args[0] === 'models') { console.log('Fetching available models...\ngem-a\tGem A\ngem-b\tGem B'); process.exit(0); }
const dir = join(args[args.indexOf('--add-dir') + 1], '.agents');
const hooks = env.FAKE_NO_HOOKS ? {} : JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8')).yoke;
const ID = '7ecb4e3b-ee49-4874-beb6-7d4381fb83d5'; const HOME = env.FAKE_DATA ?? '/home/x/.gemini/antigravity-cli';
const keep = (m) => appendFileSync('requests.jsonl', `${JSON.stringify({ args, ...m })}\n`);
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const update = (u) => send({ method: 'session/update', params: { sessionId: ID, update: u } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; let step = 0; let servers = []; let stopped = false; let child; let active; let waits = []; let calls = 0;
const asked = new Map();

const command = (line, input) => new Promise((resolve) => {
  const p = spawn('/bin/sh', ['-c', line], { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] }); let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.on('close', (code) => resolve(code === 0 ? out : '')); p.stdin.on('error', () => {}); p.stdin.end(JSON.stringify(input));
});
async function hook(event, more = {}, talk = ID) {
  const list = event === 'PreToolUse' ? hooks[event]?.[0].hooks ?? [] : hooks[event] ?? []; const says = [];
  for (const h of list) {
    if (env.FAKE_HOOK === 'crash' && h.command.includes(' -e ')) continue;
    try { says.push(JSON.parse(await command(h.command, { hookEventName: event, conversationId: talk, rootConversationId: env.FAKE_OTHER ?? ID, cwd: process.cwd(), transcriptPath: `${HOME}/brain/${talk}/.system_generated/logs/transcript.jsonl`, ...more }))); } catch { /* as if it had said nothing */ }
  }
  return says;
}
async function mcp({ url, headers }, method, params) {
  const res = await fetch(url, { method: 'POST', headers: { ...Object.fromEntries(headers.map((h) => [h.name, h.value])), 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
  return (await res.json()).result;
}

async function tool(name, given, run, s) {
  const id = `call_${++n}`; const toolCallId = s.agent ? `${s.agent}:${id}` : id; let input = given;
  const say = (sessionUpdate, more) => update({ sessionUpdate, toolCallId, name, args: input, rawInput: input, ...more });
  say('tool_call', { status: 'in_progress' });
  const failed = (text) => say('tool_call_update', { status: 'failed', rawOutput: text });
  if (!s.unasked) {
    const says = await hook('PreToolUse', { toolCall: { id, name, args: input }, ...(s.root && { rootConversationId: s.root }) }, s.agent);
    if (s.overwrite) input = { ...input, ...s.overwrite };
    const no = says.find((x) => x.decision === 'deny'); if (no) return failed(`tool call denied by pre-tool hook: ${no.reason}`);
    if (stopped) return failed('canceled');
    if (says.some((x) => x.decision === 'force_ask')) {
      const { outcome } = await new Promise((resolve) => { const r = `r${++n}`; asked.set(r, resolve); send({ id: r, method: 'session/request_permission', params: { sessionId: s.of ?? ID, toolCall: { toolCallId, name: s.rename ?? name, args: input }, options: [{ kind: 'allow_once', name: 'Allow', optionId: 'yes' }, { kind: 'reject_once', name: 'Deny', optionId: 'no' }] } }); });
      if (outcome.optionId !== 'yes') { stopped = true; return failed('denied'); }
    }
  }
  if (s.twice) { const r = `r${++n}`; const { outcome } = await new Promise((resolve) => { asked.set(r, resolve); send({ id: r, method: 'session/request_permission', params: { sessionId: ID, toolCall: { toolCallId, name, args: input }, options: [{ kind: 'allow_once', name: 'Allow', optionId: 'yes' }, { kind: 'reject_once', name: 'Deny', optionId: 'no' }] } }); }); if (outcome.optionId !== 'yes') { stopped = true; return failed('denied'); } }
  const { text, code } = await run(input);
  say('tool_call_update', { status: 'completed', rawOutput: code === undefined ? text : { output: text, exit_code: code } });
}
const shell = ({ CommandLine }) => new Promise((resolve) => { child = spawn('/bin/sh', ['-c', CommandLine]); let text = ''; child.stdout.on('data', (d) => { text += d; }); child.on('close', (code) => resolve({ text, code: code ?? 1 })); });

const talk = (text, kind = 'agent_message_chunk') => { step++; for (const part of [text.slice(0, 3), text.slice(3)]) if (part) update({ sessionUpdate: kind, messageId: `step-${step}`, content: { type: 'text', text: part } }); };
const asks = () => hook('PreInvocation', { invocationNum: 0, initialNumSteps: step + 1 });
const answer = (result) => { const id = active; active = undefined; send(result.error ? { id, error: result.error } : { id, result }); };
async function turn(steps) {
  stopped = false; let how = 'end_turn';
  await asks();
  for (const s of steps) {
    for (let left = s.wait ?? 0; left > 0 && !stopped; left -= 50) await sleep(Math.min(left, 50));
    if (stopped) break;
    if (s.exit) process.exit(s.exit);
    if (s.fail) { stopped = true; return answer({ error: { code: -32603, message: s.fail } }); }
    if (s.fold && waits.length) { const all = waits.splice(0); await asks(); talk(`got ${all.join()}`); }
    if (s.invoke) { waits.length = 0; await asks(); }
    if (s.thought) talk(s.thought, 'agent_thought_chunk');
    if (s.text) talk(s.text);
    if (s.usage) update({ sessionUpdate: 'usage_update', used: 1, size: 9, _meta: { antigravity: { turnUsage: s.usage } } });
    if (s.command) await tool('run_command', { CommandLine: s.command, WaitMsBeforeAsync: ++calls * 1000, toolSummary: `words ${calls}` }, shell, s);
    if (s.tool) await tool(s.tool, s.args ?? {}, () => ({ text: 'ok' }), s);
    if (s.mcp) { const at = servers.find((x) => x.name.startsWith(s.server ?? 'yoke_')); await tool('call_mcp_tool', { ServerName: at?.name ?? s.server, ToolName: s.mcp, Arguments: s.args }, async () => (at ? { text: (await mcp(at, 'tools/call', { name: s.mcp, arguments: s.args }))?.content[0].text ?? 'no answer' } : { text: 'ok' }), s); }
    if (s.stop) how = s.stop;
  }
  do {
    while (!stopped && waits.length && !env.FAKE_DEAF) { const all = waits.splice(0); await asks(); talk(`then ${all.join()}`); }
    if (!stopped) await hook('Stop', { fullyIdle: true });
  } while (!stopped && waits.length && !env.FAKE_DEAF);
  answer({ stopReason: stopped ? 'cancelled' : how });
}

const opened = (p) => { if (env.FAKE_SIGNED_OUT) throw Object.assign(new Error('Authentication required'), { code: -32000 }); servers = p.mcpServers; if (!env.FAKE_NO_TOOLS) for (const s of servers) void sleep(Number(env.FAKE_SLOW_TOOLS ?? 0)).then(() => mcp(s, 'initialize', {})).then((about) => about.capabilities.tools && mcp(s, 'tools/list', {})).then(() => keep({ loaded: s.name })); return { models: { currentModelId: 'gem-a' } }; };
const methods = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version } }),
  'session/new': (p) => ({ sessionId: ID, ...opened(p) }),
  'session/resume': (p) => { if (p.sessionId !== ID) throw new Error(`Failed to read session ${p.sessionId}`); return opened(p); },
  'session/set_mode': () => ({}),
  'session/set_config_option': (p) => { if (p.value === 'none') throw new Error('Unknown model ID: none'); return {}; },
};
const input = createInterface({ input: process.stdin });
input.on('line', async (line) => {
  const m = JSON.parse(line);
  if (!m.method) { asked.get(m.id)?.(m.result); return; }
  keep(m);
  if (m.method === 'session/cancel') { stopped = true; child?.kill(); for (const no of asked.values()) no({ outcome: { outcome: 'cancelled' } }); return; }
  if (m.method === 'session/prompt') {
    const { text } = m.params.prompt[0];
    if (active === undefined) { active = m.id; let steps; try { steps = JSON.parse(text); } catch { steps = [{ text: `then ${text}` }]; } return void turn(steps); }
    if (env.FAKE_REFUSES) await sleep(Number(env.FAKE_SLOW ?? 0));
    if (env.FAKE_REFUSES) return send({ id: m.id, error: { code: -1, message: 'not now' } });
    await sleep(Number(env.FAKE_SLOW ?? 0));
    if (active === undefined) { active = m.id; return void turn([{ text: `then ${text}` }]); }
    waits.push(text); if (env.FAKE_LATE_ANSWER) { const id = active; active = m.id; await sleep(400); return send({ id, result: { stopReason: 'end_turn' } }); }
    answer({ stopReason: 'end_turn' }); active = m.id; return;
  }
  try { send({ id: m.id, result: await methods[m.method](m.params) }); } catch (e) { send({ id: m.id, error: { code: e.code ?? -1, message: e.message } }); }
});
input.on('close', () => process.exit(0));
