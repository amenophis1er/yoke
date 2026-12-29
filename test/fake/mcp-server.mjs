#!/usr/bin/env node
// An MCP server on its input and output, for the tests. It keeps its process id, its environment's names and its calls in the folder it runs in.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv[2] === 'broken') { console.error('no browser here'); process.exit(3); }
if (process.argv[2] === 'stubborn') { process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); setInterval(() => {}, 1000); console.error(`key ${process.env.KEY}`); }
appendFileSync('server.jsonl', `${JSON.stringify({ pid: process.pid, args: process.argv.slice(2), given: process.env.GIVEN, hook: 'YOKE_HOOK_TOKEN' in process.env })}\n`);
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const tool = (name, properties = {}) => ({ name, description: name, inputSchema: { type: 'object', properties } });
const answers = {
  initialize: (p) => ({ protocolVersion: p.protocolVersion, capabilities: { ...(process.argv[2] !== 'empty' && { tools: {} }), resources: {} }, serverInfo: { name: 'x', version: '1' } }),
  'tools/list': (p) => (process.argv[2] === 'pages' && !p.cursor ? { tools: [tool('go_to', { url: { type: 'string' } })], nextCursor: 'b' } : process.argv[2] === 'pages' ? { tools: [tool(process.argv[3])] } : { tools: [tool('go_to', { url: { type: 'string' } }), tool('look'), tool('_go_to'), ...(process.argv[2] === 'dots' ? [tool('go.to')] : [])] }),
  'resources/list': () => ({ resources: [{ uri: 'x://notes', name: 'notes' }] }),
  'resources/templates/list': () => ({ resourceTemplates: [] }),
  'resources/read': (p) => ({ contents: [{ uri: p.uri, text: 'resource words' }] }),
  'tools/call': (p) => { appendFileSync('server-calls.jsonl', `${JSON.stringify(p.name)}\n`); return { content: p.name === 'look' ? [{ type: 'image', data: PIXEL, mimeType: 'image/png' }] : [{ type: 'text', text: `at ${p.arguments.url}` }] }; },
};
createInterface({ input: process.stdin }).on('line', (line) => {
  if (process.argv[3] === 'mute') return;
  const m = JSON.parse(line); if (m.method === 'notifications/cancelled') appendFileSync('server-calls.jsonl', `${JSON.stringify(m)}\n`);
  if (m.params?.name === 'die') process.exit(1);
  if (m.params?.name === 'hang') return void appendFileSync('server-calls.jsonl', `${JSON.stringify(m)}\n`);
  if (m.id === undefined || !m.method) return;
  const answer = answers[m.method];
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(answer ? { result: answer(m.params ?? {}) } : { error: { code: -32601, message: 'no' } }) })}\n`);
}).on('close', () => { if (process.argv[2] !== 'stubborn') process.exit(0); });
