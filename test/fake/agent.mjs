// A stand-in for a coding agent: a program of its own, spoken to in JSON-RPC, with a shell, saved sessions and an MCP
// client. It has no model. It reads the scenarios' prompts literally: a tool to call by name, a command in backticks.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const home = process.env.FAKE_HOME;
const quirk = process.env.FAKE_QUIRK ?? '';
mkdirSync(home, { recursive: true });
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const event = (e) => send({ method: 'event', params: e });
const waiting = new Map();
let n = 0;
const ask = (method, params) => new Promise((resolve) => { const id = `a${++n}`; waiting.set(id, resolve); send({ id, method, params }); });

let server; let session; let interrupted = false; let child;
const file = (id) => join(home, `${id}.json`);

async function mcp(method, params) {
  const res = await fetch(server.url, { method: 'POST', headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
  const { result, error } = await res.json();
  if (error) throw new Error(error.message);
  return result;
}

async function shell(command) {
  const id = randomUUID();
  event({ type: 'tool_call', id, name: 'shell', input: { command } });
  if (quirk !== 'unasked') {
    const verdict = await ask('approve', { id, tool: 'shell', input: { command } });
    if (!verdict.allow) return event({ type: 'tool_result', id, text: verdict.reason, isError: true }), false;
  }
  if (interrupted) return false;
  const text = await new Promise((resolve) => {
    let out = '';
    child = spawn('/bin/sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('exit', () => resolve(out));
  });
  child = undefined;
  event({ type: 'tool_result', id, text, isError: false });
  return true;
}

async function turn(prompt) {
  interrupted = false;
  const usage = { inputTokens: prompt.length, outputTokens: 7 };
  if (quirk === 'crash') { console.error(`giving up, token ${server?.token}`); process.exit(3); }
  if (quirk === 'fail') throw new Error('the provider is down');
  const word = /code word of this conversation is (\w+)/.exec(prompt)?.[1];
  if (word) session.word = word;
  let ok = true;
  const tool = /Call the (\w+) tool for "([^"]+)"/.exec(prompt);
  if (tool) {
    const id = randomUUID(); const input = { product: tool[2] };
    event({ type: 'tool_call', id, name: tool[1], input });
    const r = await mcp('tools/call', { name: tool[1], arguments: input });
    event({ type: 'tool_result', id, text: r.content[0].text, isError: r.isError });
    ok = !r.isError;
    if (ok) event({ type: 'text', text: r.content[0].text });
  }
  const commands = [...prompt.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  if (/same call again/.test(prompt)) commands.push(session.last);
  for (const command of commands) { session.last = command; writeFileSync(file(session.id), JSON.stringify(session)); if (!interrupted) ok = await shell(command); }
  if (/tell me the code word/.test(prompt)) event({ type: 'text', text: session.word });
  writeFileSync(file(session.id), JSON.stringify(session));
  if (!interrupted) event({ type: 'text', text: ok ? 'done' : 'refused' });
  return { status: interrupted ? 'interrupted' : 'completed', usage };
}

const methods = {
  async open({ tools, resume, prompt }) {
    if (quirk === 'slow-open') await new Promise((r) => setTimeout(r, 60000));
    server = tools;
    if (server) { await mcp('initialize', { protocolVersion: '2025-06-18' }); await mcp('tools/list', {}); }
    if (resume && !existsSync(file(resume))) throw new Error('no such session');
    session = resume ? JSON.parse(readFileSync(file(resume), 'utf8')) : { id: randomUUID(), systemPrompt: prompt };
    return { id: session.id };
  },
  // Answers at once; the turn ends with a notification, as Codex's does.
  turn({ prompt }) { turn(prompt).then((r) => send({ method: 'ended', params: r }), (e) => send({ method: 'ended', params: { error: e.message } })); return {}; },
  interrupt() { if (quirk === 'stubborn') return {}; interrupted = true; child?.kill(); return {}; },
};

if (quirk === 'stubborn') process.on('SIGTERM', () => {});
const input = createInterface({ input: process.stdin });
input.on('line', async (line) => {
  const m = JSON.parse(line);
  if (!m.method) { waiting.get(m.id)?.(m.result ?? { allow: false, reason: m.error?.message }); return; }
  try { send({ id: m.id, result: await methods[m.method](m.params) }); } catch (e) { send({ id: m.id, error: { code: -1, message: e.message } }); }
});
if (quirk !== 'stubborn') input.on('close', () => { child?.kill(); process.exit(0); });
