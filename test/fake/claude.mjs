#!/usr/bin/env node
// A stand-in for `claude`, for what the real one does not do on demand. The prompt is a JSON list of steps. It speaks to
// the Agent SDK as Claude Code does. What it is told is kept in requests.jsonl, and its arguments in args.json.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const version = process.env.FAKE_VERSION ?? '2.1.358';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(`${version} (Claude Code)`); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: !process.env.FAKE_SIGNED_OUT })); process.exit(0); }
writeFileSync('args.json', JSON.stringify(args));
writeFileSync('app.json', JSON.stringify(process.env.CLAUDE_AGENT_SDK_CLIENT_APP ?? null));

const session_id = /--(?:session-id|resume)[= ](\S+)/.exec(args.join(' '))?.[1];
const send = (m) => process.stdout.write(`${JSON.stringify({ session_id, uuid: `u${++n}`, ...m })}\n`);
const waiting = new Map(); let n = 0; let hook; let mine; let stubborn = false; let skills; let stopped = false; let cwd = process.cwd();
const ask = (request) => new Promise((resolve) => { const request_id = `r${++n}`; waiting.set(request_id, resolve); send({ type: 'control_request', request_id, request }); });
const totals = (t) => ({ total_cost_usd: t.cost, modelUsage: { a: { inputTokens: t.input, outputTokens: t.output, cacheReadInputTokens: t.read ?? 0, cacheCreationInputTokens: 0 } } });
const before = args.some((a) => a.startsWith('--resume')) ? { cost: 1, input: 1000, output: 100 } : { cost: 0, input: 0, output: 0 };
let used = before;
const result = (r = {}) => send({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, usage: {}, permission_denials: [], ...totals(used), ...r });
const say = (type, content, parent_tool_use_id = null, more = {}) => send({ type, message: { role: type, content }, parent_tool_use_id, ...more });

/** As Claude Code does: a hook that fails, or gives no answer, refuses when it was set to block. */
async function hooked(tool_name, tool_input, tool_use_id) {
  const { response, error } = await ask({ subtype: 'hook_callback', callback_id: hook.hookCallbackIds[0], tool_use_id, input: { hook_event_name: 'PreToolUse', session_id, cwd, tool_name, tool_input, tool_use_id } });
  if (error) return hook.onFailure === 'block' ? 'failed' : undefined;
  const { permissionDecision, permissionDecisionReason } = response.hookSpecificOutput ?? {};
  return permissionDecision === 'allow' ? undefined : permissionDecisionReason;
}

// What it is told during a turn: taken up at the next step, or else in a turn of its own. A list of steps is a prompt.
const told = []; let busy = false;
const text = (m) => (typeof m.message.content === 'string' ? m.message.content : m.message.content[0].text);
const replay = (m) => { if (args.includes('--replay-user-messages')) send({ type: 'user', message: m.message, parent_tool_use_id: null, uuid: m.uuid, isReplay: true }); };
const takeUp = () => { const all = told.splice(0); all.forEach(replay); if (all.length) say('assistant', [{ type: 'text', text: `got ${all.map(text)}` }]); };
async function turns(m) {
  if (busy) return void told.push(m);
  busy = true; replay(m); await turn(JSON.parse(text(m)));
  while (told.length) { stopped = false; const next = told.shift(); send({ type: 'system', subtype: 'init', cwd }); replay(next); if (text(next) === 'crash') { say('assistant', [{ type: 'text', text: 'then' }]); setTimeout(() => process.exit(7), 100); await new Promise(() => {}); } say('assistant', [{ type: 'text', text: `then ${text(next)}` }]); result(); }
  busy = false;
}
async function turn(steps) {
  if (process.env.FAKE_LEFTOVER) { send({ type: 'system', subtype: 'init', cwd }); result({ origin: { kind: 'task-notification' } }); }
  send({ type: 'system', subtype: 'init', cwd, model: 'claude-x' });
  for (const s of steps) {
    if (stopped) return;
    if (s.exit) { process.stderr.write('it broke\n'); process.exit(s.exit); }
    if (s.wait) await new Promise((r) => setTimeout(r, s.wait)); if (stopped) return; if (s.fold) takeUp();
    if (s.cd) cwd = s.cd;
    if (s.used) used = { cost: before.cost + s.used.cost, input: before.input + s.used.input, output: before.output + s.used.output, read: s.used.read };
    if (s.text) say('assistant', [{ type: 'text', text: s.text }], s.parent ?? null, s.error ? { error: s.error } : {});
    if (s.tasks) send({ type: 'system', subtype: 'background_tasks_changed', tasks: s.tasks.map((description) => ({ task_id: 't', task_type: 'local_agent', description })) });
    if (s.init) send({ type: 'system', subtype: 'init', cwd });
    if (s.result) result(s.result);
    if (s.hang) { stubborn = true; process.on('SIGTERM', () => {}); spawn('/bin/sh', ['-c', 'echo $$ > pid.txt; exec sleep 45'], { stdio: 'ignore' }); await new Promise(() => {}); }
    if (s.skill) { const { response, error } = await ask({ subtype: 'hook_callback', callback_id: skills.hookCallbackIds[0], input: { hook_event_name: 'PreSkillShellCommand', cwd, tool_name: 'Bash', tool_input: { command: s.skill }, tool_use_id: `s${++n}`, command_name: 'x', invoked_by: 'claude' } }); if (!error && response.hookSpecificOutput?.permissionDecision === 'allow') spawnSync('/bin/sh', ['-c', s.skill]); }
    if (s.mine) await fetch(mine.url, { method: 'POST', headers: { ...mine.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: s.mine, arguments: s.input } }) });
    if (s.permission) say('assistant', [{ type: 'text', text: (await ask({ subtype: 'can_use_tool', ...s.permission })).response.behavior }]);
    const name = s.command ? 'Bash' : s.mine ? `mcp__${mine.name}__${s.mine}` : s.tool; if (!name) continue;
    const input = s.command ? { command: s.command, description: s.description ?? 'words' } : s.input; const id = s.id ?? `toolu_${++n}`;
    const call = () => say('assistant', [{ type: 'tool_use', id, name, input }], s.parent ?? null);
    if (!s.late) call();
    const refused = await hooked(name, input, id);
    if (s.late) call();
    if (s.silent) continue;
    const r = !refused && s.command ? spawnSync('/bin/sh', ['-c', s.command], { encoding: 'utf8' }) : undefined;
    say('user', [{ type: 'tool_result', tool_use_id: id, content: refused ?? r?.stdout ?? 'ok', is_error: !!refused }], s.parent ?? null);
  }
  if (!stopped && !steps.some((s) => s.result)) result();
}

const answers = {
  async initialize(r) {
    for (const [name, { url, headers }] of Object.entries(r.mcpServers ?? {})) { mine = { name, url, headers }; await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }); }
    hook = r.hooks?.PreToolUse[0]; skills = r.hooks?.PreSkillShellCommand[0]; return { commands: [], models: [{ value: 'default', displayName: 'Default', description: '' }, { value: 'opus', displayName: 'Opus', description: '' }], claude_code_version: version, hooks_applied: !process.env.FAKE_NO_HOOKS, hook_on_failure_supported: !process.env.FAKE_NO_BLOCK, mcp_servers_applied: true, settings_applied: true };
  },
  get_hooks_listing: () => (process.env.FAKE_NO_LISTING ? {} : { hooks: [{ disabled: true }, ...(process.env.FAKE_ACTIVE_HOOK ? [{}] : [])], policy: { policyHookCount: Number(process.env.FAKE_POLICY ?? 0), ...(process.env.FAKE_UNREADABLE ? { policyUnreadable: true } : {}) } }),
  get_usage: () => ({ session: { ...totals(before), model_usage: totals(before).modelUsage } }),
  interrupt(r) { stopped = true; if (r.cancel_queued) told.length = 0; setImmediate(() => result({ subtype: 'error_during_execution', is_error: true, result: undefined, errors: ['[ede_diagnostic]'] })); return {}; },
};
createInterface({ input: process.stdin }).on('line', async (line) => {
  appendFileSync('requests.jsonl', `${line}\n`);
  const m = JSON.parse(line);
  if (m.type === 'control_response') return waiting.get(m.response.request_id)?.(m.response);
  if (m.type === 'user') return void turns(m);
  if (m.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: await answers[m.request.subtype]?.(m.request) ?? {} } });
}).on('close', () => { if (stubborn) setInterval(() => {}, 1000); else process.exit(0); });
