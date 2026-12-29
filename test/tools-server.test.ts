import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Verdict } from '../src/gate.js';
import { serveTools, type ToolsServer } from '../src/tools-server.js';
import type { AppTool } from '../src/index.js';
import { price } from './scenarios.js';

let server: ToolsServer;
afterEach(() => server.close());
const start = async (tools: AppTool[], verdict: Verdict = { allow: true }) => { const ask = vi.fn(async () => verdict); server = await serveTools(tools, ask, new AbortController().signal); return ask; };
const post = (body: unknown, init: RequestInit = {}) => fetch(server.url, { method: 'POST', headers: { authorization: `Bearer ${server.token}` }, body: typeof body === 'string' ? body : JSON.stringify(body), ...init });
const rpc = async (method: string, params?: unknown) => (await post({ jsonrpc: '2.0', id: 1, method, params })).json() as Promise<{ result: Record<string, unknown>; error: { code: number } }>;

describe('the server of the app\'s tools', () => {
  it('answers nobody without the token', async () => {
    const ask = await start([price()]);
    for (const authorization of ['', 'Bearer ', `Bearer ${'0'.repeat(64)}`, server.token]) {
      expect((await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_price' } }, { headers: { authorization } })).status).toBe(401);
    }
    expect(ask).not.toHaveBeenCalled();
  });

  it('is on loopback only', async () => { await start([]); expect(new URL(server.url).hostname).toBe('127.0.0.1'); });

  it('agrees on a version and lists the tools', async () => {
    await start([price()]);
    expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });
    expect((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion).toBe('2025-11-25');
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    let listed = false; void server.listed.then(() => { listed = true; });
    await new Promise((r) => setTimeout(r, 20)); expect(listed).toBe(false);
    const { result } = await rpc('tools/list');
    expect(result.tools).toEqual([{ name: 'get_price', description: 'The price of a product.', inputSchema: price().inputSchema }]);
    await server.listed;
  });

  it('runs one that was asked about before it was made without asking again, once, and only that very call', async () => {
    const ran = vi.fn(); const ask = await start([price(ran)]); const input = { product: 'mug' };
    expect(await server.before({ id: 'a', tool: 'get_price', input })).toEqual({ allow: true }); expect(ran).not.toHaveBeenCalled();
    await rpc('tools/call', { name: 'get_price', arguments: { product: 'cup' } }); expect(ask).toHaveBeenCalledTimes(2);
    await rpc('tools/call', { name: 'get_price', arguments: input }); expect(ask).toHaveBeenCalledTimes(2);
    await rpc('tools/call', { name: 'get_price', arguments: input }); expect(ask).toHaveBeenCalledTimes(3); expect(ran).toHaveBeenCalledTimes(3);
  });

  it('asks before it runs a tool, and does not run a refused one', async () => {
    const ran = vi.fn();
    const ask = await start([price(ran)], { allow: false, kind: 'denied', reason: 'not today' });
    expect((await rpc('tools/call', { name: 'get_price', arguments: { product: 'mug' } })).result).toEqual({ content: [{ type: 'text', text: 'not today' }], isError: true });
    expect(ask).toHaveBeenCalledWith({ id: expect.any(String), tool: 'get_price', input: { product: 'mug' } });
    expect(ran).not.toHaveBeenCalled();
  });

  it('gives a tool that throws back as an error the agent can read', async () => {
    await start([{ ...price(), run: () => { throw new Error('no stock'); } }]);
    expect((await rpc('tools/call', { name: 'get_price' })).result).toEqual({ content: [{ type: 'text', text: 'no stock' }], isError: true });
  });

  it('says that a slow answer is still coming, to an agent that takes a stream', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let finish!: (text: string) => void;
      await start([{ ...price(), run: () => new Promise((resolve) => { finish = resolve; }) }]);
      const call = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_price' } }, { headers: { authorization: `Bearer ${server.token}`, accept: 'application/json, text/event-stream' } });
      await vi.waitFor(() => expect(finish).toBeDefined());
      vi.advanceTimersByTime(30_000);
      const response = await call; // it has begun before there is an answer
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      finish('$12.40');
      const [first, second, last] = (await response.text()).split('\n\n');
      expect([first, second]).toEqual([': still waiting', ': still waiting']);
      expect(JSON.parse(last!.replace('event: message\ndata: ', ''))).toMatchObject({ id: 1, result: { content: [{ text: '$12.40' }] } });
    } finally { vi.useRealTimers(); }
  });

  it('keeps nothing going for an agent that hung up on a tool that never ends', async () => {
    const clear = vi.spyOn(globalThis, 'clearInterval'); const set = vi.spyOn(globalThis, 'setInterval');
    let begun!: () => void; const running = new Promise<void>((r) => { begun = r; });
    await start([{ ...price(), run: () => { begun(); return new Promise(() => {}); } }]);
    const ac = new AbortController();
    const call = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_price' } }, { signal: ac.signal, headers: { authorization: `Bearer ${server.token}`, accept: 'text/event-stream' } }).catch(() => {});
    await running; const timer = set.mock.results.at(-1)!.value as NodeJS.Timeout; ac.abort(); await call;
    await vi.waitFor(() => expect(clear).toHaveBeenCalledWith(timer));
    expect(timer.hasRef()).toBe(false);
    clear.mockRestore(); set.mockRestore();
  });

  it('stops a tool when the agent hangs up', async () => {
    const stopped = vi.fn(); let begun!: () => void; const running = new Promise<void>((r) => { begun = r; });
    await start([{ ...price(), run: (_i, { signal }) => new Promise((resolve) => { begun(); signal.addEventListener('abort', () => { stopped(); resolve(''); }); }) }]);
    const ac = new AbortController();
    const call = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_price' } }, { signal: ac.signal }).catch(() => {});
    await running; ac.abort(); await call;
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
  });

  it('answers what it does not understand with an error', async () => {
    const ask = await start([price()]);
    expect((await rpc('tools/call', { name: 'other' })).error.code).toBe(-32602);
    expect((await rpc('tools/call', { name: 'get_price', arguments: [1] })).error.code).toBe(-32602);
    expect((await rpc('resources/list')).error.code).toBe(-32601);
    expect((await post('{')).status).toBe(400);
    expect((await post('null')).status).toBe(400);
    expect((await post(`"${'x'.repeat(11 * 1024 * 1024)}"`)).status).toBe(413);
    expect((await fetch(server.url, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(405);
    expect(ask).not.toHaveBeenCalled();
  });
});
