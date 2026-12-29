import { isAbsolute } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ENDED, message, RunGate, untilAborted, type Verdict } from './gate.js';
import { Messages } from './messages.js';
import { SERVER_NAME } from './mcp-servers.js';
import { serveTools, type ToolsServer } from './tools-server.js';
import { Recorder, type Exit } from './trace.js';
import { type AgentEnv, YokeError, type AgentModel, type Capabilities, type DoneEvent, type GateLevel, type Run, type RunEvent, type RunOptions, type Runner, type RunTraceEnd, type ToolCall, type Usage } from './types.js';

/** The variables that say where an agent keeps its sign-in. */
const ACCOUNT = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'HOME'];

/**
 * For an adapter to throw: the agent has no sign-in that works. `how` is what puts it right, `said` the agent's own words.
 * `env`: the app's changes. When they choose another account, the person has to sign in to that one, and not to their usual one.
 */
export class SignInNeeded extends Error {
  constructor(agent: string, how: string, said?: string, env: AgentEnv = {}) {
    const account = ACCOUNT.filter((name) => name in env);
    super(`${agent} needs a sign-in: ${how}${account.length ? `, with the ${account.join(' and ')} this app uses for it` : ''}${said ? ` (${said})` : ''}`);
  }
}

/** For an adapter to throw once it has a session: the agent could not begin, and its model was asked nothing. */
export class SetupFailed extends Error {}

/** A model as models() gives it. */
export const model = (id: string, name?: string, isDefault?: boolean): AgentModel => ({ id, name: name || id, ...(isDefault && { isDefault }) });

/** What one agent needs to be driven. Everything the agents have in common is in createRunner. */
export interface Adapter {
  id: string;
  can: Capabilities;
  /** Start the agent and open its session, without giving it the prompt. */
  open(context: RunContext): Promise<OpenSession>;
  /** Ask the agent for its models. When the signal aborts, stop its program: that must settle this. */
  models(signal: AbortSignal): Promise<AgentModel[]>;
}

export interface RunContext {
  options: RunOptions;
  /** the app's tools, already served; left out when the app gave none */
  tools?: ToolsServer;
  /** aborts when the app stops the run, or leaves it */
  signal: AbortSignal;
  /**
   * Ask about a call before it runs. Not for the app's own tools: their server asks. The input must hold everything that
   * decides what the call does, such as the folder a command runs in: an approval is compared on it.
   */
  ask(call: { id: string; tool: string; input: Record<string, unknown> }): Promise<Verdict>;
  /** Never to appear in what the app is told: a token the adapter made for this run. */
  secret(text: string): void;
  /** What the app says during the run: for an adapter that can pass it on. It closes them as the turn ends. */
  messages: Messages;
  /** What the agent says of itself, for the app's records. */
  about(agent: { version?: unknown; model?: unknown }): void;
  /** To be told as the agent's program ends. */
  exited(exit: Exit): void;
  emit(event: Exclude<RunEvent, { type: 'session' | 'done' | 'usage' }>): void;
  /** What the session has used() may have changed: the app is told if so. */
  counted(): void;
  /** Runs when the run is over, however it ends, even if open() has not returned. Last added, first run. */
  cleanup(fn: () => Promise<void> | void): void;
}

export interface OpenSession {
  id: string;
  /** what this session really has, on this machine: checked before the prompt is sent */
  gate: GateLevel;
  /** Give it the prompt; settles when the turn ends. exited: it failed because the agent's program ended. */
  start(): Promise<Pick<DoneEvent, 'error'> & { status: 'success' | 'stopped' | 'limit' | 'error'; exited?: boolean }>;
  /** What the run has used so far, as the agent reported it: read when the turn is over, however it ended. */
  used(): Usage | undefined;
  /** Ask the agent to end its turn; start() then settles. */
  stop(): Promise<void> | void;
}

/** Lets the refusal reach the agent before its turn is interrupted, so that it is in the session. */
const PAUSE_MS = 50;
/** How long an agent has to end its turn when asked, before its program is stopped. */
const STOP_MS = 5000;
/** How often the app is told that a call is still open. */
const OPEN_MS = 30_000;
/** How long an agent has to list its models. */
const MODELS_MS = 30_000;
/** How long one step of the cleanup may take. More than a program needs to be killed. */
const CLEANUP_MS = 8000;

const STRENGTH: Record<GateLevel, number> = { none: 0, partial: 1, 'every-call': 2 };

export function createRunner(adapter: Adapter): Runner {
  return {
    id: adapter.id,
    can: adapter.can,
    run(options) {
      check(adapter, options);
      return drive(adapter, options);
    },
    async models() {
      const signal = AbortSignal.timeout(MODELS_MS);
      try { return await untilAborted(adapter.models(signal), signal); } catch (error) {
        throw signal.aborted ? new Error(`${adapter.id} did not list its models in ${MODELS_MS / 1000} seconds`) : error;
      }
    },
  };
}

function check({ id, can }: Adapter, o: RunOptions): void {
  const invalid = (text: string) => new YokeError('invalid_options', text);
  if (typeof o.gate !== 'function' && o.gate !== 'ungated') throw invalid('gate is missing: pass a function, or \'ungated\' to let the agent do anything');
  if (o.acceptGate !== undefined && o.acceptGate !== 'partial' && o.acceptGate !== 'none') throw invalid('acceptGate must be \'partial\' or \'none\'');
  if (o.maxToolCalls !== undefined && !(Number.isInteger(o.maxToolCalls) && o.maxToolCalls > 0)) throw invalid('maxToolCalls must be a whole number, 1 or more');
  if (!isAbsolute(o.cwd)) throw invalid('cwd must be a full path');
  if (o.sandbox !== undefined) {
    const { network, temp, write } = o.sandbox ?? {};
    if (o.sandbox === null || typeof o.sandbox !== 'object' || Array.isArray(o.sandbox)) throw invalid('sandbox must be an object, such as { network: true }');
    const unknown = Object.keys(o.sandbox).find((key) => !['network', 'temp', 'write'].includes(key));
    if (unknown) throw invalid(`sandbox has no ${unknown}: only network, temp and write`);
    if (network !== undefined && typeof network !== 'boolean') throw invalid('sandbox.network must be true or false');
    if (temp !== undefined && typeof temp !== 'boolean') throw invalid('sandbox.temp must be true or false');
    if (write !== undefined && !(Array.isArray(write) && write.every((path) => typeof path === 'string' && isAbsolute(path)))) throw invalid('sandbox.write must be a list of full paths');
  }
  if (o.readOnly !== undefined && typeof o.readOnly !== 'boolean') throw invalid('readOnly must be true or false');
  if (o.readOnly) {
    if (!can.readOnly) throw invalid(`${id} cannot be held to reading: readOnly is for Codex`);
    if (o.sandbox) throw invalid('readOnly leaves nothing to open: drop sandbox');
    if (o.userSetup) throw invalid('readOnly cannot hold what the user has set up: drop userSetup');
  }
  const servers = checkServers(o);
  const names = new Set<string>();
  for (const { name } of o.tools ?? []) {
    if (!/^[\w-]{1,64}$/.test(name)) throw invalid(`not a tool name: ${name}`);
    if (names.has(name)) throw invalid(`two tools are named ${name}`);
    names.add(name);
  }
  const weak = tooWeak(id, can.gate, o);
  if (weak) throw new YokeError('gate_too_weak', weak);
  if (o.session !== undefined && !can.resume) throw new YokeError('no_resume', `${id} cannot continue a session`);
  if (servers && !can.mcpServers) throw new YokeError('no_mcp_servers', `${id} cannot be given MCP servers`);
  if (o.tools?.length && !can.hostTools) throw new YokeError('no_host_tools', `${id} cannot be given the app's tools`);
}

/** Whether there is any. What is wrong is said without the values: one may be a key. */
function checkServers(o: RunOptions): boolean {
  if (o.mcpServers === undefined) return false;
  const invalid = (text: string) => new YokeError('invalid_options', text);
  if (o.mcpServers === null || typeof o.mcpServers !== 'object' || Array.isArray(o.mcpServers)) throw invalid('mcpServers must be an object of names and servers');
  const all = Object.entries(o.mcpServers);
  const texts = (of: unknown): boolean => Object.values(of as object).every((value) => typeof value === 'string' && !value.includes('\0'));
  for (const [name, server] of all) {
    if (!SERVER_NAME.test(name) || name.length > 32) throw invalid(`not a name for an MCP server: ${name}. It takes letters and digits, with - between, up to 32`);
    if (server === null || typeof server !== 'object') throw invalid(`mcpServers.${name} must be an object, such as { command, args }`);
    const unknown = Object.keys(server).find((key) => !['command', 'args', 'env'].includes(key));
    if (unknown) throw invalid(`mcpServers.${name} has no ${unknown}: only command, args and env`);
    if (typeof server.command !== 'string' || !server.command || server.command.includes('\0')) throw invalid(`mcpServers.${name}.command must be the program to run`);
    if (server.args !== undefined && !(Array.isArray(server.args) && texts(server.args))) throw invalid(`mcpServers.${name}.args must be a list of texts`);
    if (server.env !== undefined && !(server.env !== null && typeof server.env === 'object' && !Array.isArray(server.env) && texts(server.env))) throw invalid(`mcpServers.${name}.env must be an object of names and texts`);
  }
  if (!all.length) return false;
  if (o.userSetup) throw invalid('mcpServers cannot go with userSetup: one of the user\'s could have the same name');
  if (o.readOnly) throw invalid('mcpServers cannot go with readOnly: a server is not held to reading');
  return true;
}

function tooWeak(id: string, level: GateLevel, o: RunOptions): string | undefined {
  if (o.gate === 'ungated' || STRENGTH[level] >= STRENGTH[o.acceptGate ?? 'every-call']) return undefined;
  return `${id} does not ask about every call (its gate is '${level}'). To run it anyway, pass acceptGate: '${level}'.`;
}

/**
 * The run as the app reads it. Leaving it stops the agent at once, also while a next() is waiting: a generator alone
 * would hold the return back until that one settles.
 */
function drive(adapter: Adapter, options: RunOptions): Run {
  const left = new AbortController();
  const queue = new Queue<RunEvent>();
  const messages = new Messages();
  const events = read(adapter, options, left, queue, messages);
  const run: Run = {
    send(text) {
      if (!adapter.can.send) throw new YokeError('no_send', `${adapter.id} cannot be told anything while it works`);
      if (left.signal.aborted || options.signal?.aborted) messages.close();
      return messages.send(text);
    },
    next: () => events.next(),
    return: () => { left.abort(); return events.return(); },
    throw: (error) => { left.abort(); return events.throw(error); },
    [Symbol.asyncIterator]: () => run,
    [Symbol.asyncDispose]: async () => { await run.return(); }, // `await using`
  };
  return run;
}

async function* read(adapter: Adapter, options: RunOptions, left: AbortController, events: Queue<RunEvent>, messages: Messages): AsyncGenerator<RunEvent, void, void> {
  const finished = work(adapter, options, left.signal, events, messages).finally(() => events.close());
  try {
    yield* events;
  } finally {
    left.abort(); // the app left the loop: stop the agent before returning
    await finished;
  }
}

/** One run, from start to its done event. Never rejects. */
async function work(adapter: Adapter, options: RunOptions, left: AbortSignal, events: Queue<RunEvent>, messages: Messages): Promise<void> {
  const signal = options.signal ? AbortSignal.any([options.signal, left]) : left;
  const cleanups: (() => Promise<void> | void)[] = [];
  let tools: ToolsServer | undefined;
  let session: OpenSession | undefined;
  let running = false;
  let over = false;
  let failure = 'setup' as NonNullable<DoneEvent['failure']>['kind']; // what an error is from here on
  const record = new Recorder(adapter.id, options);
  record.started();
  let stopper: RunTraceEnd['stoppedBy']; // the first of the two
  const stops = () => { stopper = left.aborted ? 'left' : 'signal'; messages.close(); };
  if (signal.aborted) stops(); else signal.addEventListener('abort', stops, { once: true });

  const secrets = new Set<string>();
  const hide = (text: string) => { for (const s of secrets) text = text.replaceAll(s, '[token]'); return text; };
  const open = new Map<string, NodeJS.Timeout>();
  // Counted twice, since neither sees all in time: the agent's calls as it tells of them, also those it refuses by
  // itself, and the questions about them, since a call of an app's tool can be asked about before it is told of.
  const count = (seen: Set<string>, id: string) => {
    seen.add(id);
    if (seen.size <= (options.maxToolCalls ?? Infinity) || gate.limited) return;
    gate.limit();
    messages.close();
    setTimeout(interrupt, PAUSE_MS);
  };
  const opened = (id: string) => {
    close(id);
    let times = 0;
    open.set(id, setInterval(() => { if (!record.exit) emit({ type: 'tool_open', id, seconds: ++times * OPEN_MS / 1000 }); }, OPEN_MS));
  };
  const close = (id: string) => { clearInterval(open.get(id)); open.delete(id); };
  const told = new Set<string>();
  const asked = new Set<string>();
  const emit = (event: RunEvent) => {
    if (over) return;
    // An agent's program colors its log, for a terminal.
    if (event.type === 'log') event = { ...event, text: hide(stripVTControlCharacters(event.text)) };
    record.saw(event);
    if (event.type === 'tool_result') close(event.id);
    events.push(event);
    if (event.type === 'tool_call') { opened(event.id); count(told, event.id); }
  };
  messages.seen = (id) => emit({ type: 'message_seen', id });
  let spent: string | undefined;
  const counted = () => {
    const usage = running ? session?.used() : undefined;
    const now = JSON.stringify(usage);
    if (!usage || now === spent || !Object.values(usage).some((n) => n > 0)) return;
    spent = now;
    emit({ type: 'usage', usage: { ...usage } });
  };
  const log = (text: string) => emit({ type: 'log', text });
  // A step that fails or hangs keeps neither the next ones nor the done event waiting.
  const cleanUp = async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try { await inTime(Promise.resolve().then(fn), CLEANUP_MS); } catch (error) { log(`cleaning up failed: ${message(error)}`); }
    }
  };

  let interrupt!: () => void;
  const interrupted = new Promise<void>((resolve) => { interrupt = resolve; });
  const gate = new RunGate(options.gate, signal, { defer: () => { messages.close(); setTimeout(interrupt, PAUSE_MS); }, log });
  const ask = async (source: ToolCall['source'], call: { id: string; tool: string; input: Record<string, unknown> }): Promise<Verdict> => {
    // Nothing may run before the session's gate has been checked, nor once the run is over.
    if (!running || !session) return ENDED;
    count(asked, call.id);
    return gate.ask({ id: call.id, session: session.id, source, tool: call.tool, input: call.input });
  };

  const attempt = async (): Promise<DoneEvent> => {
    if (signal.aborted) return { type: 'done', status: 'stopped' };
    if (options.tools?.length) {
      tools = await serveTools(options.tools, (call) => ask('app', call), signal);
      secrets.add(tools.token);
      cleanups.push(tools.close);
    }
    const cleanup = (fn: () => Promise<void> | void) => {
      if (over) void Promise.resolve().then(fn).catch(() => {}); // open() went on after the run was stopped
      else cleanups.push(fn);
    };
    session = await untilAborted(adapter.open({ options, tools, signal, emit, counted, cleanup, messages, about: (agent) => record.about(agent), exited: (exit) => record.exited(exit), secret: (text) => { if (text) secrets.add(text); }, ask: (call) => ask('agent', call) }), signal);
    const weak = tooWeak(adapter.id, session.gate, options);
    if (weak) { failure = 'gate'; return { type: 'done', status: 'error', error: weak }; }
    record.ready(session.id);
    failure = 'agent';
    emit({ type: 'session', id: session.id });

    running = true;
    signal.addEventListener('abort', interrupt, { once: true });
    if (signal.aborted) return { type: 'done', status: 'stopped' };
    const turn = session.start();
    turn.catch(() => {}); // it may fail after it is no longer waited for
    const { exited, ...result } = await Promise.race([turn, interrupted.then(() => undefined)])
      ?? await stopTurn(session, turn);
    if (exited) failure = 'exited';
    return { type: 'done', ...result };
  };

  let done: DoneEvent;
  try {
    done = await attempt();
  } catch (error) {
    done = { type: 'done', status: 'error', error: message(error) };
    if (error instanceof SignInNeeded) failure = 'sign_in';
    else if (error instanceof SetupFailed) failure = 'setup';
    else if (failure === 'agent' && record.exit) failure = 'exited';
  }
  record.closing();
  messages.close();
  running = false;
  gate.close();
  if (signal.aborted) done = { type: 'done', status: 'stopped', deferred: gate.deferred };
  else if (gate.deferred) done = { type: 'done', status: 'waiting_approval', deferred: gate.deferred };
  else if (gate.limited) done = { type: 'done', status: 'limit', error: `The agent reached the limit of ${options.maxToolCalls} tool calls` };
  if (done.status === 'limit') done.limitedBy = gate.limited ? 'maxToolCalls' : 'agent';
  done.usage = session?.used();
  // Now: the app may still leave, or its signal abort, while the cleanup runs.
  const stoppedBy: RunTraceEnd['stoppedBy'] = done.status !== 'stopped' ? undefined : stopper ?? 'agent';
  if (done.error !== undefined) done = { ...done, error: hide(done.error) };
  if (done.status === 'error') done = { ...done, failure: { kind: failure } };
  await cleanUp();
  // Every call the app was told of has a result, also one the agent said nothing more of, or was making when it ended.
  for (const id of [...open.keys()]) emit({ type: 'tool_result', id, text: `${adapter.id} did not say how this call ended.`, isError: true });
  over = true;
  await cleanUp(); // what open() added meanwhile
  record.ended(done, {
    failure: done.status === 'limit' || done.status === 'stopped' ? done.status : done.failure?.kind,
    stoppedBy,
    gate: options.gate === 'ungated' ? undefined : { ...gate.counts, waitedMs: Math.round(gate.counts.waitedMs) },
  });
  if (messages.left.length) done = { ...done, unseen: messages.left };
  events.push(done);
}

/** Ask for the turn to end; an agent that does not is stopped by the cleanup that follows. */
async function stopTurn(session: OpenSession, turn: ReturnType<OpenSession['start']>): ReturnType<OpenSession['start']> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ status: 'stopped' }>((resolve) => { timer = setTimeout(() => resolve({ status: 'stopped' }), STOP_MS); });
  try {
    const asked = Promise.resolve().then(() => session.stop()).then(() => turn);
    return await Promise.race([turn, asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

function inTime(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`still not done after ${ms} ms`)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

class Queue<T> implements AsyncIterable<T> {
  #items: T[] = [];
  #closed = false;
  #wake: (() => void) | undefined;

  push(item: T): void { this.#items.push(item); this.#wake?.(); }
  close(): void { this.#closed = true; this.#wake?.(); }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, void> {
    for (;;) {
      while (this.#items.length) yield this.#items.shift()!;
      if (this.#closed) return;
      await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
  }
}
