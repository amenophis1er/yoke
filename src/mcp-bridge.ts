import { setTimeout as sleep } from 'node:timers/promises';
import { pathWith } from './find.js';
import { message, untilAborted } from './gate.js';
import { serveLoopback, type Loopback } from './loopback.js';
import { START_SECONDS } from './mcp-servers.js';
import { startRpc } from './process.js';
import type { AgentEnv, McpServer } from './types.js';

const VERSION = '2025-06-18';
/** More pages of tools than any server has: one that always has a next one would never be done. */
const PAGES = 100;

type Json = Record<string, unknown>;

export interface Program extends Loopback {
  /** settles once the agent has asked for its tools */
  listed: Promise<void>;
  /** the tools it has, as it describes them */
  offers: unknown;
}

/**
 * Starts an MCP server of the app's and offers it to the agent over http, for an agent that would go on in silence without one that
 * does not start. The agent never has its environment. Rejects when the server does not start.
 */
export async function serveProgram(name: string, server: McpServer, { cwd, env, cleanup, log }: { cwd: string; env?: AgentEnv; cleanup(fn: () => Promise<void> | void): void; log(text: string): void }): Promise<Program> {
  const said: string[] = [];
  const all = { ...env, ...server.env };
  let started = false;
  let closing = false;
  const program = startRpc(server.command, server.args ?? [], { cwd, env: { ...all, PATH: pathWith(server.command, all) }, servers: true }, {
    onRequest: (method) => { if (method === 'ping') return {}; throw new Error(`yoke does not answer ${method}`); },
    onNotify: () => {},
    onLog: (line) => { said.push(line); if (said.length > 5) said.shift(); log(`${name}: ${line}`); },
    onExit: () => { if (started && !closing) log(`The MCP server ${name} has ended: its calls fail from here on`); },
  });
  cleanup(() => { closing = true; return program.close(); });
  const failed = (why: string) => new Error(`The MCP server ${name} did not start: ${[why, ...said].join('\n')}`);
  /** All its tools, in one page: whether an agent asks for a next one is not known. */
  const list = async () => {
    const tools: unknown[] = [];
    for (let cursor: unknown, page = 0; page < PAGES && (page === 0 || cursor); page++) {
      const { tools: some, nextCursor } = await program.call('tools/list', cursor ? { cursor } : {});
      if (Array.isArray(some)) tools.push(...some);
      cursor = nextCursor;
    }
    return tools;
  };
  const start = async () => {
    const about = await program.call('initialize', { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'yoke', version: '0' } });
    program.notify('notifications/initialized');
    if (!(about.capabilities as Json | undefined)?.tools) return { about };
    return { about, offers: await list() };
  };
  const { about, offers } = await Promise.race([
    start().catch((error) => { throw failed(message(error)); }),
    sleep(START_SECONDS * 1000, undefined, { ref: false }).then(() => { throw failed(`it said nothing for ${START_SECONDS} seconds`); }),
  ]);
  started = true;

  let seen!: () => void;
  const listed = new Promise<void>((resolve) => { seen = resolve; });
  if (!offers) seen(); // there is nothing to ask it for
  const open = new Set<{ id: unknown; requestId: number }>(); // the agent's requests, with the id each has here
  const cancel = (one: { id: unknown; requestId: number }) => { if (open.delete(one)) program.notify('notifications/cancelled', { requestId: one.requestId, reason: 'The agent no longer waits for it' }); };
  const loopback = await serveLoopback(async (body, gone) => {
    const m = (body ?? {}) as { id?: unknown; method?: unknown; params?: Json };
    if (m.method === 'notifications/cancelled') {
      const [one, other] = [...open].filter(({ id }) => id === m.params?.requestId);
      if (one && !other) cancel(one); // two clients of the agent can use the same id
    }
    if (m.id === undefined || m.id === null || typeof m.method !== 'string') return undefined; // the rest is about its connection to yoke
    const { _meta, ...params } = m.params ?? {};
    let sent: { id: unknown; requestId: number } | undefined;
    const hungUp = () => { if (sent) cancel(sent); };
    try {
      if (m.method === 'initialize') return { body: { jsonrpc: '2.0', id: m.id, result: about } };
      if (m.method === 'ping') return { body: { jsonrpc: '2.0', id: m.id, result: {} } };
      if (m.method === 'server/discover') throw new Error('no such method');
      if (m.method === 'tools/list') {
        // When it has ended meanwhile, the run goes on without it, as when it ends later.
        try { return { body: { jsonrpc: '2.0', id: m.id, result: { tools: await list() } } }; } finally { seen(); }
      }
      gone.addEventListener('abort', hungUp, { once: true });
      const result = await untilAborted(program.call(m.method, params, (requestId) => { sent = { id: m.id, requestId }; open.add(sent); }), gone);
      return { body: { jsonrpc: '2.0', id: m.id, result } };
    } catch (error) {
      return { body: { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: message(error) } } };
    } finally {
      gone.removeEventListener('abort', hungUp);
      if (sent) open.delete(sent);
    }
  });
  cleanup(loopback.close);
  return { ...loopback, listed, offers };
}
