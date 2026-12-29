import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { ask } from './find.js';
import { message, untilAborted } from './gate.js';
import type { AgentEnv } from './types.js';

/** How long a program has to end by itself before it is killed. */
const GRACE_MS = 2000;
/** And one with MCP servers: Codex gives each 2 seconds of its own before it kills it, and only Codex can. */
const SERVERS_GRACE_MS = 4000;
/** How long what an agent had started may live on after it. */
const LEFT_MS = 1000;

export interface RpcHandlers {
  onRequest(method: string, params: Record<string, unknown>): Promise<unknown> | unknown;
  onNotify(method: string, params: Record<string, unknown>): void;
  onLog(line: string): void;
  onExit?: OnExit;
}

/** Starts an agent only to ask it something: nothing it asks back is answered. It is stopped at the end, or by the signal. */
export async function asking<T>(command: string, args: string[], options: Parameters<typeof startRpc>[2], signal: AbortSignal, ask: (agent: RpcProcess) => Promise<T>): Promise<T> {
  signal.throwIfAborted(); // finding the program took too long
  const agent = startRpc(command, args, options, { onRequest: (method) => { throw new Error(`yoke does not answer ${method}`); }, onNotify: () => {}, onLog: () => {} });
  const stop = () => void agent.close();
  signal.addEventListener('abort', stop, { once: true });
  try { return await ask(agent); } finally {
    signal.removeEventListener('abort', stop);
    await agent.close();
  }
}

/** What a command prints, when it ends well. It is stopped by the signal, with what it started. */
export async function output(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  let code: number | null = null;
  const { child, ended, close } = startProgram(command, args, { ...options, onExit: (exit) => { code = exit.code; } });
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (more: string) => { text += more; });
  child.stderr.resume();
  const read = new Promise((resolve) => { child.stdout.once('close', resolve); });
  const stop = () => void close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const how = await ended;
    if (code !== 0) throw how;
    await untilAborted(read, signal); // something it left behind could hold it open
    return text;
  } finally { signal.removeEventListener('abort', stop); }
}

/** Called as the program ends, before anything else learns of it. */
export type OnExit = (exit: { code: number | null; signal: string | null }) => void;

export interface RpcProcess {
  /** `sent` is told the id it has, for one that may be cancelled. */
  call(method: string, params?: unknown, sent?: (id: number) => void): Promise<Record<string, unknown>>;
  notify(method: string, params?: unknown): void;
  /** Settles when the program has ended, with how. An adapter whose turn ends by a notification must watch it. */
  ended: Promise<Error>;
  /** Stops the program and what it started; settles once it is gone. */
  close(): Promise<void>;
}

interface Message { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } }

export interface Program {
  child: ChildProcessWithoutNullStreams;
  /** Settles when the program has ended, with how. */
  ended: Promise<Error>;
  /** Stops the program and what it started; settles once it is gone. */
  close(): Promise<void>;
}

/**
 * An agent's program. It leads its own process group, so that stopping it also stops the commands it is running. An agent may give its
 * commands groups of their own (Codex does), which only the agent can stop: so it is always asked to end first, and
 * killed only when it does not. `servers`: it starts MCP servers. Each leads a group, and one that does not want to stop would outlive the agent.
 */
export function startProgram(command: string, args: string[], { leaves, onExit, servers = false, ...options }: { cwd: string; env: NodeJS.ProcessEnv; leaves?: string; onExit?: OnExit; servers?: boolean }): Program {
  const grace = servers ? SERVERS_GRACE_MS : GRACE_MS;
  const child = spawn(command, args, {
    ...options,
    stdio: 'pipe',
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const release = guard(child, grace, leaves);
  let over = false;
  const ended = new Promise<Error>((resolve) => {
    const end = (error: Error) => { over = true; resolve(error); };
    child.on('error', (error) => { if (child.pid === undefined) end(new Error(`${command} did not start: ${error.message}`)); });
    child.once('exit', (code, signal) => {
      kill(child, 'SIGKILL'); // what it left running
      onExit?.({ code, signal });
      release();
      end(new Error(`${command} ended (${signal ?? `exit code ${code}`})`));
    });
  });
  child.stdin.on('error', () => {}); // it ended while being written to: 'exit' says so
  const close = async () => {
    if (over) return;
    const started = servers ? await soon(startedBy(child.pid)) : [];
    child.stdin.end();
    kill(child, 'SIGTERM');
    const timer = setTimeout(() => kill(child, 'SIGKILL'), grace);
    await ended;
    clearTimeout(timer);
    await end(started);
  };
  let closing: Promise<void> | undefined;
  return { child, ended, close: () => (closing ??= close()) };
}

/** An agent's program, spoken to in JSON-RPC, one message a line, both ways. */
export function startRpc(command: string, args: string[], options: { cwd: string; env?: AgentEnv; jsonrpc?: boolean; leaves?: string; servers?: boolean }, on: RpcHandlers): RpcProcess {
  const { child, ended, close } = startProgram(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, leaves: options.leaves, servers: options.servers, onExit: on.onExit });

  let next = 0;
  let over: Error | undefined;
  const waiting = new Map<number | string, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
  const gone = ended.then((error) => {
    over = error;
    for (const call of waiting.values()) call.reject(error);
    waiting.clear();
    return error;
  });

  const write = (m: Message) => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(options.jsonrpc === false ? m : { jsonrpc: '2.0', ...m })}\n`);
  };

  createInterface({ input: child.stderr }).on('line', (line) => on.onLog(line));
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m: Message;
    try { m = JSON.parse(line) as Message; } catch { return on.onLog(line); }
    if (m === null || typeof m !== 'object') return on.onLog(line);
    if (typeof m.method === 'string') {
      if (m.id === undefined) return on.onNotify(m.method, m.params ?? {});
      const { id, method, params = {} } = m;
      void (async () => on.onRequest(method, params))().then(
        (result) => write({ id, result: result ?? {} }),
        (error: unknown) => write({ id, error: { code: -32603, message: message(error) } }),
      );
      return;
    }
    const call = m.id === undefined ? undefined : waiting.get(m.id);
    if (!call) return;
    waiting.delete(m.id!);
    if (m.error) call.reject(new Error(m.error.message ?? `error ${m.error.code}`));
    else call.resolve((m.result ?? {}) as Record<string, unknown>);
  });

  return {
    call: (method, params = {}, sent) => new Promise((resolve, reject) => {
      if (over) return reject(over);
      const id = ++next;
      waiting.set(id, { resolve, reject });
      write({ id, method, params: params as Record<string, unknown> });
      sent?.(id);
    }),
    ended: gone,
    notify: (method, params = {}) => write({ method, params: params as Record<string, unknown> }),
    close,
  };
}

/**
 * Stops the agent when the app is gone, however it went: a small process of its own, holding a pipe from the app. The
 * pipe closing without a word means the app ended first. Nothing is added to the app itself: a library that listens for
 * its signals gets in the way of the app's own shutdown. It also removes the folder given, which the app no longer can. Returns what to call once the agent has ended.
 */
function guard(child: ChildProcessWithoutNullStreams, grace: number, leaves?: string): () => void {
  if (process.platform === 'win32' || child.pid === undefined) return () => {};
  const script = `read -r word; [ "$word" = ended ] && exit; kill -TERM -${child.pid}; sleep ${grace / 1000}; kill -KILL -${child.pid}; [ -z "$1" ] || rm -rf -- "$1"`;
  const guardian = spawn('/bin/sh', ['-c', script, 'sh', leaves ?? ''], { cwd: '/', env: { PATH: process.env.PATH }, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  guardian.on('error', () => {});
  guardian.stdin.on('error', () => {});
  guardian.unref();
  (guardian.stdin as Socket).unref();
  return () => { guardian.stdin.end('ended\n'); };
}

interface Started { pid: number; parent: number; since: number }

async function running(): Promise<Started[]> {
  if (process.platform === 'win32') return [];
  const { text } = await ask('/bin/ps', ['-A', '-o', 'pid=,ppid=,lstart='], { LC_ALL: 'C' });
  return text.split('\n').flatMap((line) => {
    const [, pid, parent, since] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    return since ? [{ pid: Number(pid), parent: Number(parent), since: Date.parse(since) }] : [];
  });
}

/** Nothing, when it takes long: the agent has to be stopped all the same. */
const soon = (found: Promise<Started[]>) => Promise.race([found, new Promise<Started[]>((resolve) => { setTimeout(resolve, LEFT_MS, []).unref(); })]);

/** All that a program has started and still runs, also through others. */
async function startedBy(pid: number | undefined): Promise<Started[]> {
  if (pid === undefined) return [];
  const all = await running();
  const found: Started[] = [];
  for (let parents = [pid]; parents.length;) {
    const next = all.filter(({ parent }) => parents.includes(parent));
    found.push(...next);
    parents = next.map((one) => one.pid);
  }
  return found;
}

/** Kills those that do not end by themselves, each with the group it leads. */
async function end(started: Started[]): Promise<void> {
  const alive = () => started.filter(({ pid }) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  for (const last = Date.now() + LEFT_MS; alive().length && Date.now() < last;) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!alive().length) return;
  const now = await soon(running()); // the number may be another program's by now. Linux can say a second more or less of the same one
  for (const { pid, since } of alive()) {
    if (!now.some((one) => one.pid === pid && Math.abs(one.since - since) <= 2000)) continue;
    for (const id of [-pid, pid]) try { process.kill(id, 'SIGKILL'); } catch { /* it has just ended, or leads none */ }
  }
}

function kill(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch { /* already gone */ }
}
