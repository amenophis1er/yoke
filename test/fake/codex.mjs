#!/usr/bin/env node
// A stand-in for `codex`, for what the real one does not do on demand. The prompt is a JSON list of steps. It runs the
// hook it is given as Codex does: by a shell, only when trusted, blocking when it fails. Requests are kept in requests.jsonl.
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const version = process.env.FAKE_VERSION ?? '0.180.0';
if (process.argv[2] === '--version') { console.log(`codex-cli ${version}`); process.exit(0); }
if (process.argv[2] === 'login') process.exit(process.env.FAKE_SIGNED_OUT ? 1 : 0);

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method, params) => send({ method, params });
const waiting = new Map(); let n = 0; const threads = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = `r${++n}`; waiting.set(id, resolve); send({ id, method, params }); });
const hash = (h) => createHash('sha256').update(JSON.stringify(h)).digest('hex');
const userHook = { key: 'user:0', source: 'user', command: 'true', currentHash: 'u', eventName: 'preToolUse' };

function hooks(id) {
  const { hooks: h } = threads.get(id); const own = h.PreToolUse[0].hooks[0];
  return [{ key: 'flags:0', source: 'sessionFlags', command: own.command, currentHash: hash(own), eventName: 'preToolUse' }, userHook].map((x) => {
    const state = h.state?.[x.key] ?? {}; const known = x.source === 'user' || state.trusted_hash === x.currentHash;
    return { ...x, enabled: state.enabled !== false, trustStatus: known && !process.env.FAKE_DISTRUST ? 'trusted' : 'untrusted' };
  });
}

const runHook = (threadId, call) => new Promise((resolve) => {
  const own = threads.get(threadId).hooks.PreToolUse[0].hooks[0];
  const child = spawn('/bin/sh', ['-c', own.command], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  child.on('close', (code) => {
    const reason = /"deny"/.test(out) && JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
    // As Codex 0.180.0 logs it: in color, as an error, without the last full stop.
    if (reason) process.stderr.write(`\x1b[2m2026-12-27T18:15:25Z\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2mcodex_core::tools::router\x1b[0m: \x1b[3merror\x1b[0m=Command blocked by PreToolUse hook: ${reason.replace(/\.$/, '')}\n`);
    resolve(code !== 0 ? own.onFailure !== 'block' : !reason);
  });
  child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', ...call }));
});

// What the client says during a turn: taken up at the next step. Emptied when the turn is interrupted.
let steers; const drain = (threadId) => { const all = steers?.splice(0) ?? []; for (const { clientUserMessageId: clientId } of all) for (const at of ['started', 'completed']) notify(`item/${at}`, { threadId, item: { type: 'userMessage', id: `i${++n}`, clientId } }); return all.map((s) => s.input[0].text); };
async function turn(threadId, steps) {
  steers = [];
  const done = (status, error) => { drain(threadId); steers = undefined; notify('turn/completed', { threadId, turn: { id: 't1', status, error } }); };
  const say = (text) => notify('item/completed', { threadId, item: { type: 'agentMessage', id: `m${++n}`, text } });
  notify('turn/started', { threadId, turn: { id: 't1' } });
  for (const s of steps) {
    if (s.error) notify('error', { threadId, turnId: 't1', willRetry: true, ...s.error });
    if (s.wait) { await new Promise((r) => setTimeout(r, s.wait)); const got = drain(threadId); if (s.fail) return done('failed', s.fail); if (got.length) say(`got ${got}`); }
    if (s.hang) await new Promise(() => {});
    if (s.log) process.stderr.write(`${s.log}\n`);
    if (s.exit) process.exit(s.exit);
    if (s.fail) return done('failed', s.fail);
    if (s.usage) notify('thread/tokenUsage/updated', { threadId: s.thread ?? threadId, turnId: 't1', tokenUsage: { last: s.usage, total: s.total ?? s.usage } });
    if (s.item) notify('item/completed', { threadId: s.thread ?? threadId, item: s.item });
    if (s.request) notify('item/completed', { threadId, item: { type: 'agentMessage', id: `m${++n}`, text: JSON.stringify(await ask(s.request, { threadId, turnId: 't1', ...s.params })) } });
    if (s.tool) { await runHook(threadId, { tool_name: s.tool, tool_input: s.input, tool_use_id: `exec-${++n}`, session_id: threadId, cwd: process.cwd(), ...s.extra }); }
    if (s.command) {
      const id = `exec-${++n}`; const cwd = process.cwd();
      if (!await runHook(threadId, { tool_name: 'Bash', tool_input: { command: s.command }, tool_use_id: id, cwd })) continue;
      if (s.more) { // under on-request, only what leaves the sandbox is asked about
        const { decision } = await ask('item/commandExecution/requestApproval', { threadId, turnId: 't1', itemId: id, environmentId: 'local', command: `/bin/zsh -lc '${s.command}'`, commandActions: [{ command: s.command }], cwd, ...s.more });
        if (decision !== 'accept') { notify('item/completed', { threadId, item: { type: 'commandExecution', id, status: 'declined', aggregatedOutput: null } }); continue; }
      }
      const r = spawnSync('/bin/sh', ['-c', s.command], { encoding: 'utf8' });
      notify('item/completed', { threadId, item: { type: 'commandExecution', id, status: r.status ? 'failed' : 'completed', aggregatedOutput: r.stdout + r.stderr } });
    }
  }
  for (let got; (got = drain(threadId)).length;) say(`got ${got}`);
  done('completed', null);
}

const listTools = (config) => {
  const server = Object.values(config.mcp_servers).find((x) => x.url);
  if (server) void fetch(server.url, { method: 'POST', headers: server.http_headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
};
// The sandbox as Codex reports it back; FAKE_OPEN, with parts of it other than asked.
const sandboxOf = ({ extends: base, filesystem: f, network }, roots) => ({ type: base === ':read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: network.enabled, writableRoots: roots.slice(1), excludeTmpdirEnvVar: f[':tmpdir'] === 'read', excludeSlashTmp: f[':slash_tmp'] === 'read', ...JSON.parse(process.env.FAKE_OPEN ?? '{}') });
const start = ({ config, permissions, runtimeWorkspaceRoots: roots }) => { const id = `thread-${++n}`; threads.set(id, config); if (hooks(id).some((h) => h.source === 'user' && h.enabled)) appendFileSync('user-hook-ran', id); return { approvalsReviewer: process.env.FAKE_REVIEWER ?? 'user', sandbox: sandboxOf(config.permissions[permissions], roots), activePermissionProfile: process.env.FAKE_NO_PROFILE ? null : { id: permissions }, thread: { id }, model: 'gpt-x', instructionSources: ['/home/me/.codex/AGENTS.md'] }; };
const methods = {
  'account/read': () => ({ account: process.env.FAKE_SIGNED_OUT ? null : { type: 'chatgpt', email: 'x' }, requiresOpenaiAuth: !process.env.FAKE_OWN_PROVIDER }),
  initialize: (p) => ({ userAgent: `${p.clientInfo.name}/${version} (Mac OS) (${p.clientInfo.name}; ${p.clientInfo.version})` }),
  // Two pages, as the real one may give.
  'model/list': ({ cursor }) => (cursor ? { data: [{ id: 'b', model: 'gpt-b', displayName: 'B', isDefault: false }], nextCursor: null } : { data: [{ id: 'a', model: 'gpt-a', displayName: 'A', isDefault: true }], nextCursor: 'more' }),
  'config/read': () => ({ config: { model: process.env.FAKE_MODEL ?? null, agents: { max_depth: 2, helper: { description: 'x' } }, mcp_servers: Object.fromEntries((process.env.FAKE_SERVERS ?? 'theirs').split(',').map((s) => [s, { command: 'x' }])) } }),
  'thread/start': (p) => { const t = start(p); if (p.ephemeral) return t; listTools(p.config); notify('thread/tokenUsage/updated', { threadId: t.thread.id, tokenUsage: { last: { inputTokens: 400 }, total: { inputTokens: 1000 } } }); return t; },
  'thread/resume': (p) => start(p),
  'hooks/list': (p) => ({ data: [{ hooks: p.threadId ? hooks(p.threadId) : [{ ...userHook, enabled: true, trustStatus: 'trusted' }] }] }),
  'turn/start': (p) => { setImmediate(turn, p.threadId, JSON.parse(p.input[0].text)); return { turn: { id: 't1' } }; },
  'turn/steer': (p) => { if (!steers || p.expectedTurnId !== 't1') throw new Error('no active turn to steer'); steers.push(p); return { turnId: 't1' }; },
  'turn/interrupt': (p) => { steers = undefined; notify('turn/completed', { threadId: p.threadId, turn: { id: 't1', status: 'interrupted' } }); return {}; },
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (!m.method) return waiting.get(m.id)?.(m.result ?? { error: m.error.message });
  appendFileSync('requests.jsonl', `${line}\n`);
  if (m.id === undefined) return;
  try { send({ id: m.id, result: methods[m.method](m.params) }); } catch (error) { send({ id: m.id, error: { code: -32600, message: error.message } }); }
}).on('close', () => process.exit(0));
