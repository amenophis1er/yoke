import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ask, find, pathWith } from './find.js';
import { canonical } from './gate.js';
import { serveLoopback } from './loopback.js';
import { AppServers, CALL_SECONDS, START_SECONDS } from './mcp-servers.js';
import { PLUGIN } from './opencode-plugin.js';
import type { Message } from './messages.js';
import { output, startRpc, type RpcProcess } from './process.js';
import { createRunner, model, SignInNeeded, type OpenSession, type RunContext } from './runner.js';
import { detected, reliable } from './tested.js';
import { sum } from './trace.js';
import type { AgentEnv, AgentModel, Capabilities, Detected, Runner, RunnerOptions, Usage } from './types.js';

const CAN: Capabilities = { gate: 'every-call', resume: true, hostTools: true, usage: 'cost', send: true, readOnly: false, mcpServers: true };
/** How long OpenCode has to load yoke's plugin and the app's tools. */
const READY_MS = 30_000;
/** How long the plugin has to give the last of what was used, once the turn is over. */
const OVER_MS = 2000;
/** How long the plugin has to say that a message is in the session, once the run ends. */
const KEPT_MS = 1000;

/**
 * The server of the app's tools. It is the same for every run: a session that goes on repeats the names it has seen. The
 * plugin removes any server of the user's that could pass for it, and so skip the gate.
 */
const SERVER = 'yoke';
/**
 * Put before the name of every agent. OpenCode's own server, when it starts, goes on with every session that looks
 * interrupted: also with one of yoke's, whose app was killed or is still running it, and there no gate is asked. An agent
 * only yoke's plugin has makes that fail before a model is called. So a session is left with it.
 */
const AGENT = 'yoke-gated-';

/** Never read from the project; and nothing is reloaded, or updated, while it runs. */
const ENV = {
  OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_FILEWATCHER_DISABLE: '1', OPENCODE_DISABLE_FILEWATCHER: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
};
/** What a user may have turned on: work on other machines or in other folders than the gate is told, and on its own. */
const FLAGS = ['machines', 'full_codemode', 'codemode_repl', 'codemode_agents', 'home_memory', 'project_overlay', 'console_watches', 'mcp_skills', 'artifacts', 'env_secrets'];
/** The parts of OpenCode that load what the user has set up. Their providers and models are kept: the app may name one. */
const USER_SETUP = ['agent', 'command', 'compatibility', 'instruction', 'mcp', 'reference', 'skill'];
/** Never loaded: programs of the user's that would run with a call, and that the gate is not shown. */
const NEVER = ['formatter', 'shell'];

type Json = Record<string, unknown>;

export function openCode(options: RunnerOptions = {}): Runner {
  return createRunner({ id: 'opencode', can: CAN, open: (context) => open(context, options), models: (signal) => models(options, signal) });
}

export async function detectOpenCode(env?: AgentEnv): Promise<Detected | undefined> {
  const path = await find('opencode', env);
  if (!path) return undefined;
  // --standalone: otherwise it leaves a server running in the background.
  const [version, login] = await Promise.all([ask(path, ['--version'], env), ask(path, LOGIN, env)]);
  const number = /\d+\.\d+\.\d+\S*/.exec(version.text)?.[0];
  if (!version.ok || !number) return undefined;
  return detected('opencode', path, number, login.ok && connected(login.text), CAN);
}

/** Without --standalone, OpenCode would leave a server running. */
const LOGIN = ['auth', 'list', '--standalone', '--format', 'json'];
const connected = (list: string): boolean => /"connections":/.test(list);

async function models(given: RunnerOptions, signal: AbortSignal): Promise<AgentModel[]> {
  const path = given.path ?? await find('opencode', given.env);
  if (!path) throw new Error('OpenCode is not installed');
  const text = await output(path, ['models', '--standalone'], { cwd: tmpdir(), env: { ...process.env, ...given.env, PATH: pathWith(path, given.env), ...ENV, OPENCODE_CONFIG_CONTENT: JSON.stringify(config(false)) } }, signal);
  return text.split('\n').map((line) => line.trim()).filter((line) => /^[^\s/]+\/\S+$/.test(line)).map((id) => model(id));
}

/** OpenCode's configuration for yoke, over the user's own. `plugin`: the folder of yoke's. */
function config(userSetup: boolean, plugin?: string): Json {
  return {
    // The user's own plugins are always off: one could change a call after it was allowed. Leaving one out is not
    // enough, since its file would still be read, and so run: only a policy is looked at before that.
    policies: [{ action: 'integration.use', resource: 'plugin:*', effect: 'deny' }, ...(plugin ? [{ action: 'integration.use', resource: `plugin:${plugin}`, effect: 'allow' }] : [])],
    plugins: ['-*', 'opencode.*', ...[...NEVER, ...(userSetup ? [] : USER_SETUP)].map((name) => `-opencode.config.${name}`), ...(plugin ? [plugin] : [])],
    snapshots: false, update: 'disable', share: 'disabled', automations: false,
  };
}

async function open(context: RunContext, given: RunnerOptions): Promise<OpenSession> {
  const { options, tools, emit, messages } = context;
  const path = given.path ?? await find('opencode', given.env);
  if (!path) throw new Error('OpenCode is not installed');

  const speech = new Speech(emit);
  const servers = new AppServers(options.mcpServers, true);
  for (const value of servers.secrets) context.secret(value);
  const calls = new Calls(context, speech, new Map(options.tools?.map(({ name }) => [`${SERVER}_${name}`, name])), servers);
  const usage = new UsageCount();
  let session = '';
  let ready!: (about: Json) => void;
  const loaded = new Promise<Json>((resolve) => { ready = resolve; });
  let end!: (how: Over) => void;
  const ended = new Promise<Over>((resolve) => { end = resolve; });
  let giveUp!: () => void;
  const stopping = new Promise<void>((resolve) => { giveUp = resolve; });
  const line = new Line(messages);

  const hook = await serveLoopback(async (body, gone) => {
    const { type, ...m } = (body ?? {}) as Json;
    if (type === 'call') return { body: await calls.ask(m) };
    if (type === 'result') calls.result(m);
    else if (type === 'used') { usage.add(m); context.counted(); }
    else if (type === 'model') context.about({ model: m.model });
    else if (type === 'empty') emit({ type: 'log', text: `The MCP server ${servers.plain(String(m.name))} gave no tools in 10 seconds: the run goes on without them` });
    else if (type === 'waiting') emit({ type: 'log', text: 'OpenCode has answered, and the run goes on until what it left in the background is done' });
    else if (type === 'next') { const body = await line.next(gone); return body && { body }; }
    else if (type === 'message') {
      line.kept(m.id, m.error === undefined);
      if (m.error !== undefined && !messages.closed) emit({ type: 'log', text: `OpenCode did not take a message: ${String(m.error)}` });
    } else if (type === 'lost') messages.saved(m.id, false);
    else if (type === 'failed') {
      speech.end();
      emit({ type: 'log', text: `OpenCode failed, and goes on with a message: ${(m.error as Json | undefined)?.message}` });
    } else if (type === 'said') { speech.flush(); if (String(m.text).trim()) emit({ type: m.kind === 'text' ? 'text' : 'reasoning', text: String(m.text) }); }
    else if (type === 'seen') {
      speech.before(m.step); // what it said before it got them
      messages.answered(m.ids as unknown[]);
    }
    // Without a session it broke off before there was a prompt.
    else if (type === 'over' && (m.session === session || m.session === undefined)) {
      if (m.how === 'succeeded' && line.ahead(Number(m.taken))) return undefined; // it goes on with a message it did not know of yet
      messages.close();
      end(m as unknown as Over);
    }
    else if (type === 'ready') ready(m);
    return undefined;
  });
  context.secret(hook.token);
  context.cleanup(hook.close);

  // In a file and not in the environment, which the commands OpenCode runs would see.
  const folder = await mkdtemp(join(tmpdir(), 'yoke-opencode-'));
  context.cleanup(() => rm(folder, { recursive: true, force: true }));
  const mark = `yoke_${randomBytes(4).toString('hex')}:`;
  await writeFile(join(folder, 'index.js'), PLUGIN);
  await writeFile(join(folder, 'options.json'), JSON.stringify({
    url: hook.url, token: hook.token, mark, system: options.systemPrompt ?? '', title: options.prompt.trim().split('\n')[0]!.slice(0, 80),
    agent: AGENT, server: SERVER, mcp: tools && { url: tools.url, token: tools.token, tools: options.tools!.map((t) => `${SERVER}_${t.name}`) },
    // `legacy`: otherwise it starts each a second time, only to ask what it speaks.
    servers: Object.fromEntries([...servers.all].map(([own, { server: { command, args = [], env = {} } }]) => [own, { type: 'local', command: [command, ...args], environment: env, codemode: false, protocol: 'legacy', timeout: { startup: START_SECONDS * 1000, catalog: START_SECONDS * 1000, execution: CALL_SECONDS * 1000 } }])),
    nested: options.userSetup === true, env: [...Object.keys(ENV), 'OPENCODE_CONFIG_CONTENT'],
  }), { mode: 0o600 });

  const agent = startRpc(path, ['acp'], {
    cwd: options.cwd,
    servers: servers.all.size > 0,
    leaves: folder, // OpenCode may read it again at any time, and turns the plugin off when it is gone
    env: {
      ...given.env, PATH: pathWith(path, given.env), ...ENV, OPENCODE_FLAGS: FLAGS.map((name) => `-${name}`).join(),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config(options.userSetup === true, folder)),
    },
  }, {
    onLog: (text) => emit({ type: 'log', text }),
    onExit: context.exited,
    onRequest(method, p) {
      // yoke's plugin has answered for every call it let through: what is still asked here did not go through it.
      if (method !== 'session/request_permission') throw new Error(`yoke does not answer ${method}`);
      emit({ type: 'log', text: `refused: OpenCode asked for a permission outside of a call: ${JSON.stringify((p.toolCall as Json | undefined)?.title ?? '')}` });
      return { outcome: { outcome: 'cancelled' } };
    },
    onNotify(method, p) {
      if (method === 'session/update' && p.sessionId === session) speech.read(p.update as Json);
    },
  });
  let server = 0;
  context.cleanup(async () => {
    await agent.close();
    if (server) await gone(server);
  });

  await agent.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, ...(given.app && { clientInfo: { ...given.app, version: given.app.version ?? '0' } }) });
  const place = { cwd: options.cwd, mcpServers: [] };
  const opened = options.session === undefined ? await agent.call('session/new', place) : await agent.call('session/resume', { ...place, sessionId: options.session });
  const id = options.session ?? String(opened.sessionId);
  const about = await Promise.race([loaded, agent.ended.then((error) => { throw error; }), sleep(READY_MS + (servers.all.size ? START_SECONDS * 1000 : 0), undefined, { ref: false })]);
  if (!about) throw new Error('OpenCode did not load what yoke needs to check its calls');
  context.about({ version: about.version });
  server = Number(about.pid) || 0;
  const failed = about.failed as { name: string; error: string } | undefined;
  if (failed) throw new Error(servers.plain(`The MCP server ${failed.name} did not start: ${failed.error}`));
  await useAgent(agent, id);
  if (options.model !== undefined) {
    try { await agent.call('session/set_config_option', { sessionId: id, configId: 'model', value: options.model }); } catch (error) {
      // It lists the models of the providers it can use. None of this provider: it is not connected, or not known.
      const known = (opened.configOptions as { id: string; options?: { value?: string }[] }[] | undefined)?.find((o) => o.id === 'model')?.options;
      const provider = `${options.model.split('/')[0]}/`;
      if (known && !known.some((o) => o.value?.startsWith(provider))) {
        throw new SignInNeeded('OpenCode', `connect the provider of ${options.model} with \`opencode auth login\``, error instanceof Error ? error.message : String(error), given.env);
      }
      throw error;
    }
  }
  session = id;

  const others = about.plugins as string[];
  if (others.length) emit({ type: 'log', text: `OpenCode has plugins that could not be turned off, and could change a call after the gate allowed it: ${others.join(', ')}` });

  return {
    id,
    gate: !others.length && reliable('opencode', String(about.version)) ? 'every-call' : 'partial',
    async start() {
      messages.deliver((message) => line.add(message));
      try { return await turn(); } finally {
        messages.close();
        await Promise.race([line.settled(), agent.ended]);
        line.end();
      }
    },
    used: () => usage.total,
    async stop() {
      giveUp();
      await line.settled(); // one that came after the interruption would begin another turn
      agent.notify('session/cancel', { sessionId: id });
    },
  };

  async function turn(): ReturnType<OpenSession['start']> {
    let answer: Json | undefined;
    let failed: string | undefined;
    let exited = false;
    try {
      // Marked, and the plugin takes the mark off: on its own, `/name` would run a command and not be sent.
      answer = await agent.call('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: mark + options.prompt }] });
    } catch (error) { failed = error instanceof Error ? error.message : String(error); }
    const late = () => sleep(OVER_MS, undefined, { ref: false });
    // The answer is that of the first turn. OpenCode's subagents work in the background, and wake it when they are done; so
    // does a message.
    const more = () => (line.used || (failed === undefined && line.waits) ? answer?.stopReason !== 'cancelled' : failed === undefined && answer?.stopReason === 'end_turn');
    const enough = async () => {
      if (!more()) await late();
      if (more()) await stopping.then(late); // also when a message came meanwhile
    };
    const over = await Promise.race([ended, agent.ended.then((error) => { failed ??= error.message; exited = true; }), enough()]);
    speech.flush();
    if (over?.how === 'succeeded' && failed !== undefined) { failed = undefined; answer = { stopReason: 'end_turn' }; } // a turn before the last
    if (over?.how === 'failed') failed = over.error?.message || failed || 'OpenCode failed'; // its own words say more
    if (failed !== undefined && over?.error?.type === 'provider.auth') throw new SignInNeeded('OpenCode', 'connect the model\'s provider again with `opencode auth login`', failed, given.env);
    if (failed !== undefined) return { status: /^provider\.(rate-limit|quota)$/.test(String(over?.error?.type)) ? 'limit' : 'error', error: failed, exited: exited && !over };
    if (more() && over?.how !== 'succeeded') return { status: 'stopped' };
    if (over?.how !== 'succeeded') { /* what its last step said is not how it ended */ } else if (over.finish === 'length') answer = { stopReason: 'max_tokens' };
    else if (over.finish === 'stop') answer = { stopReason: 'end_turn' };
    switch (answer?.stopReason) {
      case 'end_turn': return { status: 'success' };
      case 'cancelled': return { status: 'stopped' };
      case 'max_tokens': return { status: 'limit', error: 'The answer reached the length the model allows' };
      case 'refusal': return { status: 'error', error: 'The model refused to answer' };
      default: return { status: 'error', error: `OpenCode ended in a way yoke does not know: ${String(answer?.stopReason)}` };
    }
  }
}

/** The app's messages on their way to the plugin, which asks for one after the other. */
class Line {
  readonly #waiting: Message[] = [];
  #more: () => void = () => {};
  #given = 0;
  #answered = 0;
  #over = false;
  #all: () => void = () => {};
  private readonly messages: RunContext['messages'];

  constructor(messages: RunContext['messages']) { this.messages = messages; }

  add(message: Message): void { this.#waiting.push(message); this.#more(); }

  /** Nothing when the run is over, or when the plugin is no longer there to get it. */
  async next(gone: AbortSignal): Promise<Message | undefined> {
    gone.addEventListener('abort', () => this.#more());
    while (!this.#over && !gone.aborted && (!this.#waiting.length || this.messages.closed)) await new Promise<void>((resolve) => { this.#more = resolve; });
    if (this.#over || gone.aborted) return undefined;
    this.#given++;
    return this.#waiting.shift()!;
  }

  end(): void { this.#over = true; this.#more(); }

  /** OpenCode has it in the session's inbox, where also the next run finds it, or refused it. */
  kept(id: unknown, yes: boolean): void {
    if (yes) this.messages.saved(id);
    if (++this.#answered === this.#given) this.#all();
  }

  /** The plugin has had one, so it tells how the run ends. */
  get used(): boolean { return this.#given > 0; }
  get waits(): boolean { return this.#waiting.length > 0; }

  /** Whether there are more than the plugin had taken. */
  ahead(taken: number): boolean { return this.#given > taken || (this.#waiting.length > 0 && !this.messages.closed); }

  /** What became of each that was given is known, or will not be. */
  async settled(): Promise<void> {
    if (this.#answered === this.#given) return;
    const other = this.#all; // both a stop and the end may wait
    const all = new Promise<void>((resolve) => { this.#all = () => { other(); resolve(); }; });
    await Promise.race([all, sleep(KEPT_MS, undefined, { ref: false })]);
  }
}

/** How the session's last turn ended, once nothing it started is still at work. */
interface Over { how: 'succeeded' | 'failed' | 'interrupted'; finish?: string; error?: { type?: string; message?: string } }

/** OpenCode learns a moment later which agents there are. */
async function useAgent(agent: RpcProcess, sessionId: string): Promise<void> {
  for (const end = Date.now() + READY_MS / 10; ;) {
    try { return void await agent.call('session/set_config_option', { sessionId, configId: 'mode', value: `${AGENT}build` }); } catch (error) {
      if (Date.now() > end) throw error;
      await sleep(50);
    }
  }
}

/** OpenCode's server is not in the group of the program yoke started. It ends with it; if not, it is killed. */
async function gone(pid: number): Promise<void> {
  for (const end = Date.now() + OVER_MS; Date.now() < end; await sleep(20)) {
    try { process.kill(pid, 0); } catch { return; }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* it has just ended */ }
}

/** What the model says, put together from its pieces. */
class Speech {
  #type: 'text' | 'reasoning' = 'text';
  #message: unknown;
  #text = '';
  #ended = false;
  private readonly emit: RunContext['emit'];

  constructor(emit: RunContext['emit']) { this.emit = emit; }

  read(u: Json): void {
    const meta = (u._meta ?? {}) as Json;
    if (meta['opencode/child-session']) return; // a subagent's words are not the answer
    if (u.sessionUpdate === 'tool_call') return this.flush();
    const retry = meta['opencode/retry'] as { attempt?: number; error?: { message?: string } } | null | undefined;
    if (retry) this.emit({ type: 'log', text: `OpenCode tries again (${retry.attempt}): ${retry.error?.message}` });
    if (u.sessionUpdate !== 'agent_message_chunk' && u.sessionUpdate !== 'agent_thought_chunk') return;
    const type = u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning';
    if (this.#ended && u.messageId !== this.#message) return;
    if (type !== this.#type || u.messageId !== this.#message) this.flush();
    this.#type = type;
    this.#message = u.messageId;
    this.#text += String((u.content as Json | undefined)?.text ?? '');
  }

  /** All that is not of this message. */
  before(message: unknown): void { if (message !== this.#message) this.flush(); }

  /** From here on yoke's plugin tells what it says. The last of what it was saying may still come. */
  end(): void { this.#ended = true; }

  flush(): void {
    const text = this.#text;
    this.#text = '';
    if (text.trim()) this.emit({ type: this.#type, text });
  }
}

/** OpenCode's calls, as yoke's plugin tells them: the gate, and what the app is told. */
class Calls {
  /** Those that run. A call made by a script has the id of the script's own call, so each gets one here. */
  readonly #open: { id: string; key: string }[] = [];
  readonly #ids = new Map<string, number>();
  private readonly context: RunContext;
  private readonly speech: Speech;
  private readonly ours: Map<string, string>;
  private readonly servers: AppServers;

  constructor(context: RunContext, speech: Speech, ours: Map<string, string>, servers: AppServers) { this.context = context; this.speech = speech; this.ours = ours; this.servers = servers; }

  async ask(m: Json): Promise<{ allow: boolean; reason?: string }> {
    const { session, id: own, tool, input: given, cwd } = m;
    if (typeof own !== 'string' || typeof tool !== 'string') return { allow: false, reason: 'This call could not be checked, so it was refused.' };
    const input = given !== null && typeof given === 'object' && !Array.isArray(given) ? given as Json : { input: given };
    const shared = `${String(session)}:${own}`;
    const n = this.#ids.get(shared) ?? 0;
    this.#ids.set(shared, n + 1);
    const id = n ? `${own}/${n}` : own;
    // Those of an MCP server first: whatever the app called its own, the gate is asked.
    const shown = this.servers.shown(tool, input);
    const app = shown.tool === tool ? this.ours.get(tool) : undefined;
    this.speech.flush(); // what was said before the call
    this.context.emit({ type: 'tool_call', id, name: app ?? shown.tool, input: shown.input });
    if (app === undefined) { // the app's own: its server asks
      const verdict = input.background === true && (tool === 'shell' || tool === 'subagent')
        ? { allow: false as const, reason: 'Nothing can go on in the background here: make the same call without `background`.' }
        : await this.context.ask({ id, tool: shown.tool, input: shown.tool === tool ? { cwd, ...shown.input } : input });
      if (!verdict.allow) {
        this.context.emit({ type: 'tool_result', id, text: verdict.reason, isError: true });
        return { allow: false, reason: verdict.reason };
      }
    }
    this.#open.push({ id, key: this.#key(m) });
    return { allow: true };
  }

  result(m: Json): void {
    const key = this.#key(m);
    const at = this.#open.findIndex((call) => call.key === key);
    if (at < 0) return;
    const [call] = this.#open.splice(at, 1);
    this.context.emit({ type: 'tool_result', id: call!.id, text: String(m.text ?? ''), isError: m.isError === true });
  }

  #key(m: Json): string { return canonical([m.session, m.id, m.tool, m.input ?? null]); }
}

/** What each request to a model used, as OpenCode counts it: those of subagents too. */
class UsageCount {
  total: Usage | undefined;

  add({ tokens, cost }: Json): void {
    const { input, output, reasoning, cache } = (tokens ?? {}) as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
    const { read, write } = cache ?? {};
    const t = this.total;
    this.total = {
      inputTokens: sum(t?.inputTokens, input, read, write), outputTokens: sum(t?.outputTokens, output, reasoning),
      cacheReadTokens: sum(t?.cacheReadTokens, read), cacheWriteTokens: sum(t?.cacheWriteTokens, write),
      costUsd: sum(t?.costUsd, cost),
    };
  }
}
