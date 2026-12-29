import { setTimeout as sleep } from 'node:timers/promises';
import { pathWith } from './find.js';
import { message } from './gate.js';
import { serveLoopback, type Loopback } from './loopback.js';
import { START_SECONDS } from './mcp-servers.js';
import { startRpc } from './process.js';
import type { AgentEnv, McpServer } from './types.js';

const VERSION = '2025-06-18';

type Json = Record<string, unknown>;

/**
 * Starts an MCP server of the app's and offers it to the agent over http, for an agent that would go on in silence without one that
 * does not start. The agent never has its environment. Rejects when the server does not start.
 */
export async function serveProgram(name: string, server: McpServer, { cwd, env, cleanup, log }: { cwd: string; env?: AgentEnv; cleanup(fn: () => Promise<void> | void): void; log(text: string): void }): Promise<Loopback & { listed: Promise<void> }> {
  const said: string[] = [];
  const all = { ...env, ...server.env };
  const program = startRpc(server.command, server.args ?? [], { cwd, env: { ...all, PATH: pathWith(server.command, all) }, servers: true }, {
    onRequest: (method) => { if (method === 'ping') return {}; throw new Error(`yoke does not answer ${method}`); },
    onNotify: () => {},
    onLog: (line) => { said.push(line); if (said.length > 5) said.shift(); log(`${name}: ${line}`); },
  });
  cleanup(program.close);
  const failed = (why: string) => new Error(`The MCP server ${name} did not start: ${[why, ...said].join('\n')}`);
  const about = await Promise.race([
    program.call('initialize', { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'yoke', version: '0' } }).catch((error) => { throw failed(message(error)); }),
    sleep(START_SECONDS * 1000, undefined, { ref: false }).then(() => { throw failed(`it said nothing for ${START_SECONDS} seconds`); }),
  ]);
  program.notify('notifications/initialized');

  let seen!: () => void;
  const listed = new Promise<void>((resolve) => { seen = resolve; });
  const loopback = await serveLoopback(async (body) => {
    const m = (body ?? {}) as { id?: unknown; method?: unknown; params?: Json };
    if (m.id === undefined || m.id === null || typeof m.method !== 'string') return undefined; // what it is told is about its connection to yoke
    const { _meta, ...params } = m.params ?? {};
    try {
      if (m.method === 'server/discover') throw new Error('no such method');
      const result = m.method === 'initialize' ? about : m.method === 'ping' ? {} : await program.call(m.method, params);
      if (m.method === 'tools/list') seen();
      return { body: { jsonrpc: '2.0', id: m.id, result } };
    } catch (error) {
      return { body: { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: message(error) } } };
    }
  });
  cleanup(loopback.close);
  return { ...loopback, listed };
}
