import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { canonical, message, type Verdict } from './gate.js';
import { serveLoopback, type Loopback } from './loopback.js';
import type { AppTool, RunEvent } from './types.js';

/** The MCP versions this server speaks, newest first. */
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

export interface ToolsServer extends Loopback {
  /** settles once an agent has asked for the list of tools */
  listed: Promise<void>;
  /** Asks about a call before the agent makes it, for one that does not wait long for a call: when it then comes, it runs without being asked about again. */
  before: Ask;
}

/** How long an agent has to ask for the app's tools before it is given the prompt. */
const TOOLS_MS = 10_000;

/** Waits for the agent to have the app's tools: without them its turn would start all the same, and it would say it has none. */
export async function toolsListed(tools: ToolsServer, agent: string, ended: AbortSignal | Promise<unknown>, emit: (event: RunEvent & { type: 'log' }) => void): Promise<void> {
  const over = ended instanceof Promise ? ended : new Promise((resolve) => ended.addEventListener('abort', resolve, { once: true }));
  if (!await Promise.race([tools.listed.then(() => true), over, sleep(TOOLS_MS, false, { ref: false })])) {
    emit({ type: 'log', text: `${agent} has not asked for the app's tools after ${TOOLS_MS} ms` });
  }
}

type Ask = (call: { id: string; tool: string; input: Record<string, unknown> }) => Promise<Verdict>;
interface RpcMessage { id?: string | number | null; method?: string; params?: Record<string, unknown> }

/**
 * The app's tools, offered to an agent for the length of one run: an MCP server on loopback, behind a random token.
 * The gate is asked here, so no agent can skip it for these tools.
 */
export async function serveTools(tools: AppTool[], ask: Ask, signal: AbortSignal): Promise<ToolsServer> {
  let seen!: () => void;
  const listed = new Promise<void>((resolve) => { seen = resolve; });
  const allowed: string[] = []; // those asked about before they were made, once for each
  const before: Ask = async (call) => {
    const verdict = await ask(call);
    if (verdict.allow) allowed.push(canonical([call.tool, call.input]));
    return verdict;
  };

  const server = await serveLoopback(async (body, gone) => {
    if (body === undefined) return { status: 400, body: failure(null, -32700, 'not JSON') };
    // The agent hanging up (an interrupted turn, a killed process) stops the tool it was waiting for.
    const stop = AbortSignal.any([signal, gone]);
    const messages = (Array.isArray(body) ? body : [body]) as RpcMessage[];
    if (!messages.length || !messages.every((m) => m !== null && typeof m === 'object')) return { status: 400, body: failure(null, -32600, 'not a request') };
    const answers = (await Promise.all(messages.map((m) => answer(m, stop)))).filter((a) => a !== undefined);
    if (messages.some((m) => m.method === 'tools/list')) seen();
    if (!answers.length) return undefined;
    return { body: Array.isArray(body) ? answers : answers[0] };
  });

  async function answer(m: RpcMessage, stop: AbortSignal): Promise<object | undefined> {
    if (m.id === undefined || m.id === null || typeof m.method !== 'string') return undefined;
    const ok = (result: object) => ({ jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
      case 'initialize': {
        const asked = m.params?.protocolVersion;
        const protocolVersion = VERSIONS.find((v) => v === asked) ?? VERSIONS[0];
        return ok({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'yoke', version: '0' } });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case 'tools/call': {
        const tool = tools.find((t) => t.name === m.params?.name);
        if (!tool) return failure(m.id, -32602, 'no such tool');
        const input = m.params?.arguments ?? {};
        if (typeof input !== 'object' || input === null || Array.isArray(input)) return failure(m.id, -32602, 'arguments must be an object');
        return ok(await call(tool, input as Record<string, unknown>, stop));
      }
      default: return failure(m.id, -32601, 'no such method');
    }
  }

  async function call(tool: AppTool, input: Record<string, unknown>, stop: AbortSignal): Promise<object> {
    const result = (text: string, isError: boolean) => ({ content: [{ type: 'text', text }], isError });
    const at = allowed.indexOf(canonical([tool.name, input]));
    if (at >= 0) allowed.splice(at, 1);
    else {
      const verdict = await ask({ id: randomUUID(), tool: tool.name, input });
      if (!verdict.allow) return result(verdict.reason, true);
    }
    // The answer can come after the agent has gone: nobody is waiting for the call any more.
    if (stop.aborted) return result('The call was cancelled.', true);
    try {
      const out = await tool.run(input, { signal: stop });
      return typeof out === 'string' ? result(out, false) : result(out.text, out.isError ?? false);
    } catch (error) {
      return result(message(error), true);
    }
  }

  return { ...server, listed, before };
}

const failure = (id: string | number | null, code: number, text: string) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
