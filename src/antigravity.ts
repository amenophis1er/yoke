import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ask, find, pathWith } from './find.js';
import { canonical, type Verdict } from './gate.js';
import { serveLoopback } from './loopback.js';
import { serveProgram } from './mcp-bridge.js';
import { AppServers } from './mcp-servers.js';
import type { Message } from './messages.js';
import { output, startRpc } from './process.js';
import { createRunner, model, SignInNeeded, type OpenSession, type RunContext } from './runner.js';
import { detected, reliable } from './tested.js';
import { sum } from './trace.js';
import type { AgentEnv, AgentModel, Capabilities, Detected, Runner, RunnerOptions, Usage } from './types.js';

const CAN: Capabilities = { gate: 'every-call', resume: true, hostTools: true, usage: 'tokens', send: true, readOnly: false, mcpServers: true };

type Json = Record<string, unknown>;
interface HookEvent { hookEventName?: string; conversationId?: string; rootConversationId?: string; cwd?: string; transcriptPath?: string; initialNumSteps?: number; fullyIdle?: boolean; toolCall?: { id?: string; name?: string; args?: Json } }

/**
 * What Antigravity calls to run itself: its list of steps, and what its agents say to each other. They do nothing on the
 * machine, so the app is not asked about them, nor told. A tool of an MCP server cannot have such a name.
 */
const INTERNAL = new Set(['update_steps', 'finish', 'send_message', 'post_message', 'read_board', 'swarm_wait', 'manage_subagents']);

const UNCHECKED = 'This call could not be checked, so it was refused.';
const NO_BROWSER = 'The browser cannot be used here.';
const NOBODY = 'Nobody can answer a question here. If you cannot go on without the answer, ask it in your last message, and end your turn.';
const TAKEN = 'This server has the name of one of the app\'s, and could be taken for it, so the call was refused.';

const HOOK_SECONDS = 7 * 24 * 3600;
/** How long Antigravity has to ask for what the app's tools and servers offer. */
const READY_MS = 30_000;
/** How long it has to say that it took a message, before it is told to stop. */
const TAKEN_MS = 1000;

/**
 * The hook Antigravity runs before each call and each request to the model: it puts it to yoke, and passes the answer on. All of it is in the
 * command, but for the token, which other users could read there: that is in a file. http and not fetch, which gives up
 * after 5 minutes; a person can take longer.
 */
const HOOK = `process.exitCode=1;const [,url,file]=process.argv;let b="";process.stdin.setEncoding("utf8").on("data",d=>b+=d).on("end",()=>{`
  + `const token=require("fs").readFileSync(file,"utf8");`
  + `require("http").request(url,{method:"POST",headers:{authorization:"Bearer "+token}},r=>{let t="";`
  + `r.setEncoding("utf8").on("data",d=>t+=d).on("end",()=>{JSON.parse(t);process.stdout.write(t);process.exitCode=0})}).end(b)})`;

export function antigravity(given: RunnerOptions = {}): Runner {
  return createRunner({ id: 'antigravity', can: CAN, open: (context) => open(context, given), models: (signal) => models(given, signal) });
}

export async function detectAntigravity(env?: AgentEnv): Promise<Detected | undefined> {
  const path = await find('agy', env);
  if (!path) return undefined;
  const [version, login] = await Promise.all([ask(path, ['--version'], env), ask(path, ['login', '--status'], env)]); // of the second only whether it went well: the account is in it
  const number = /\d+\.\d+\.\d+\S*/.exec(version.text)?.[0];
  if (!version.ok || !number) return undefined;
  return detected('antigravity', path, number, login.ok, CAN);
}

async function models(given: RunnerOptions, signal: AbortSignal): Promise<AgentModel[]> {
  const path = given.path ?? await find('agy', given.env);
  if (!path) throw new Error('Antigravity is not installed');
  const text = await output(path, ['models'], { cwd: tmpdir(), env: { ...process.env, ...given.env, PATH: pathWith(path, given.env) } }, signal);
  return text.split('\n').flatMap((line) => { const [, id, name] = /^(\S+)\t(.+)$/.exec(line.trim()) ?? []; return id ? [model(id, name)] : []; });
}

async function open(context: RunContext, given: RunnerOptions): Promise<OpenSession> {
  const { options, tools, emit, messages } = context;
  const path = given.path ?? await find('agy', given.env);
  if (!path) throw new Error('Antigravity is not installed');

  // Antigravity starts what the project sets up as the session opens, and asks nobody.
  let starts = await projectStarts(options.cwd);
  const refused = (): OpenSession | undefined => {
    if (!starts || options.gate === 'ungated' || options.acceptGate !== undefined) return undefined;
    emit({ type: 'log', text: `Antigravity would run what ${starts} sets up without asking` });
    return { id: '', gate: 'partial', start: () => Promise.reject(new Error('Antigravity was not started')), used: () => undefined, stop: () => {} };
  };
  const no = refused();
  if (no) return no;
  if (!options.userSetup && await userStarts(given.env)) emit({ type: 'log', text: 'Antigravity also starts the MCP servers, hooks and plugins that the user has set up: yoke cannot turn them off' });
  if (options.sandbox) emit({ type: 'log', text: 'Antigravity keeps its sandbox as it is: yoke opens only that of Codex' });

  let session = '';
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  failed.catch(() => {}); // it may fail before it is waited for
  let ours = false; // whether Antigravity runs yoke's hooks
  let agentGone = false;

  // Antigravity writes what each offers in the user's folder, under its name: so the same name only for the same tools.
  const server = `yoke_${mark(options.tools?.map(({ name, description, inputSchema }) => [name, description, inputSchema]))}`;
  const servers = new AppServers(options.mcpServers);
  for (const value of servers.secrets) context.secret(value);
  const named = new Map<string, string>(); // the app's names for its servers, by those Antigravity has

  const speech = new Speech(emit);
  const calls = new Calls(context, speech, () => session, tools && server, named, servers);
  const usage = new UsageCount();
  const talk = new Talk(messages, (text) => agent.call('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: plain(text) }] }), {
    log: (text) => { if (!agentGone) emit({ type: 'log', text }); },
    next: () => usage.next(),
    cancel: () => agent.notify('session/cancel', { sessionId: session }),
  });

  const hook = await serveLoopback(async (body) => {
    const event = (body ?? {}) as HookEvent;
    const known = session !== '' && event.rootConversationId === session;
    if (event.hookEventName === 'PreToolUse') {
      if (!known) return { body: { decision: 'deny', reason: UNCHECKED } };
      if (event.conversationId === session) talk.answers();
      return { body: await calls.hook(event) };
    }
    if (known && event.conversationId === session) {
      ours = true;
      if (event.hookEventName === 'Stop') { if (event.fullyIdle !== false) talk.idle = true; } else talk.asks(event.initialNumSteps);
    }
    return { body: {} };
  });
  context.secret(hook.token);
  context.cleanup(hook.close);

  // Antigravity says nothing of a server that does not start, and goes on without it: so yoke starts them.
  const apps = await Promise.all([...servers.all.values()].map(async ({ name, server }) => {
    const program = await serveProgram(name, server, { cwd: options.cwd, env: given.env, cleanup: context.cleanup, log: (text) => emit({ type: 'log', text }) });
    context.secret(program.token);
    const as = `yoke_${name.replaceAll('-', '_')}_${mark([name, program.offers])}`;
    named.set(as, name);
    return { as, ...program };
  }));

  // A folder of the workspace, only for its hooks: neither the project nor what the user has set up is changed.
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'yoke-antigravity-'))); // only the user can open it
  context.cleanup(() => rm(folder, { recursive: true, force: true }));
  const token = join(folder, 'token');
  await writeFile(token, hook.token, { mode: 0o600 });
  await mkdir(join(folder, '.agents'));
  const quoted = (text: string) => `'${text.replaceAll('\'', '\'\\\'\'')}'`;
  const run = { type: 'command', command: `ELECTRON_RUN_AS_NODE=1 ${quoted(given.node ?? process.execPath)} -e ${quoted(HOOK)} ${quoted(hook.url)} ${quoted(token)}`, timeout: HOOK_SECONDS };
  // Antigravity lets a call run when a hook fails or takes too long. This one cannot: it makes it ask over ACP too, whatever
  // the user allows, and there yoke lets through only what its own hook did. A refusal of that one comes first.
  const force = { type: 'command', command: `echo ${quoted(JSON.stringify({ decision: 'force_ask' }))}`, timeout: 60 };
  await writeFile(join(folder, '.agents/hooks.json'), JSON.stringify({ yoke: { PreToolUse: [{ matcher: '*', hooks: [force, run] }], PreInvocation: [{ ...run, timeout: 60 }], Stop: [{ ...run, timeout: 60 }] } }));

  const agent = startRpc(path, ['acp', '--add-dir', folder], { cwd: options.cwd, env: { ...given.env, PATH: pathWith(path, given.env) }, leaves: folder, servers: true }, {
    onLog: (text) => emit({ type: 'log', text }),
    onExit: (exit) => { agentGone = true; context.exited(exit); },
    onRequest(method, p) {
      if (method !== 'session/request_permission') throw new Error(`yoke does not answer ${method}`);
      const call = p.toolCall as Update;
      if (messages.closed) return { outcome: { outcome: 'cancelled' } }; // it is ending: what was allowed before begins no more
      const wrong = p.sessionId === session ? calls.permits(call) : 'of another session';
      const choice = (p.options as { optionId: string; kind: string }[]).find((o) => o.kind === (wrong ? 'reject_once' : 'allow_once'));
      if (wrong) fail(new Error(`Antigravity was about to make a call ${wrong}: ${call.name}`));
      return { outcome: choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' } };
    },
    onNotify(method, p) {
      if (method !== 'session/update' || !session || p.sessionId !== session) return;
      const u = p.update as Update;
      const says = u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk';
      const does = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update';
      if ((says || does) && talk.begun && !ours) return fail(new Error('Antigravity did not run what yoke needs to check its calls'));
      if (says) { talk.answers(u.messageId); speech.read(u); }
      if (does && !calls.update(u)) fail(new Error(`Antigravity made a call without asking about it: ${u.name}`));
      // Once the prompt that was answered just before is settled: what comes after it is of the next one.
      if (u.sessionUpdate === 'usage_update') { speech.flush(); queueMicrotask(() => { usage.read(u); context.counted(); }); }
    },
  });
  context.cleanup(agent.close);

  const { agentInfo } = await agent.call('initialize', {
    protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: given.app?.name ?? 'yoke', ...(given.app?.title && { title: given.app.title }), version: given.app?.version ?? '0' },
  });
  const version = String((agentInfo as Json | undefined)?.version ?? '0');
  context.about({ version });
  const http = (name: string, { url, token }: { url: string; token: string }) => ({ type: 'http', name, url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] });
  const place = {
    cwd: options.cwd, mcpServers: [...(tools ? [http(server, tools)] : []), ...apps.map((one) => http(one.as, one))],
    ...(options.systemPrompt !== undefined && { _meta: { antigravity: { systemPrompt: { append: options.systemPrompt } } } }),
  };
  starts ??= await projectStarts(options.cwd); // the app's servers may have taken a while to start
  const now = refused();
  if (now) return now;
  const opened = await (options.session === undefined ? agent.call('session/new', place) : agent.call('session/resume', { ...place, sessionId: options.session })).catch((error: Error) => { throw signIn(error.message, given.env) ?? error; });
  const id = options.session ?? String(opened.sessionId);
  // By itself it would use the mode the user chose, which may be one that lets edits and commands through.
  await agent.call('session/set_mode', { sessionId: id, modeId: 'default' });
  if (options.model !== undefined) await agent.call('session/set_config_option', { sessionId: id, configId: 'model', value: options.model });
  context.about({ model: options.model ?? (opened.models as Json | undefined)?.currentModelId });
  const loaded = Promise.all([tools?.listed, ...apps.map((one) => one.listed)]).then(() => true);
  if (!await Promise.race([loaded, agent.ended, sleep(READY_MS, false, { ref: false })])) throw new Error('Antigravity did not load the app\'s tools');
  session = id;

  return {
    id,
    gate: !starts && reliable('antigravity', version) ? 'every-call' : 'partial',
    async start() {
      let answer: Json;
      try { answer = await Promise.race([talk.start(options.prompt), failed]); } catch (error) {
        if (agentGone) throw error;
        const said = error instanceof Error ? error.message : String(error);
        const how = signIn(said, given.env);
        if (how) throw how;
        return { status: LIMIT.test(said) ? 'limit' : 'error', error: said };
      } finally {
        messages.close();
        speech.flush();
      }
      switch (answer.stopReason) {
        case 'end_turn': return { status: 'success' };
        case 'cancelled': return { status: 'stopped' };
        case 'max_tokens': return { status: 'limit', error: 'The answer reached the length the model allows' };
        case 'max_turn_requests': return { status: 'limit', error: 'Antigravity reached the number of requests it makes in a turn' };
        case 'refusal': return { status: 'error', error: 'The model refused to answer' };
        default: return { status: 'error', error: `Antigravity ended in a way yoke does not know: ${String(answer.stopReason)}` };
      }
    },
    used: () => usage.total,
    async stop() {
      await talk.stop();
    },
  };
}

/** Google does not say how its errors are worded. */
const LIMIT = /quota|resource.?exhausted|rate.?limit|too many requests|\b429\b/i;
const signIn = (said: string, env?: AgentEnv): SignInNeeded | undefined => (/authentication required|unauthenticated|not (logged|signed) in/i.test(said) ? new SignInNeeded('Antigravity', 'run `agy login`', said, env) : undefined);

/** On its own, `/name` at the start runs a command of Antigravity's and is not sent to the model. What is put before it shows nowhere. */
const plain = (text: string): string => (/^\s*\//.test(text) ? `\u200b${text}` : text);

const mark = (of: unknown): string => createHash('sha256').update(JSON.stringify(of ?? null)).digest('hex').slice(0, 8);

const FOLDERS = ['.agents', '.agent', '_agents', '_agent'];
/** An agent of a project can bring servers and hooks of its own, as a plugin can. */
const STARTS = ['hooks.json', 'mcp_config.json', 'plugins', 'plugins.json', 'agents', 'agents.json', 'workflows', 'workflows.json'];

/** The first file of a project that has Antigravity start something, where it looks: in the folder and those above it, up to the repository's. */
async function projectStarts(cwd: string): Promise<string | undefined> {
  const own = await realpath(cwd);
  const found = async (folder: string) => {
    for (const path of [...FOLDERS.flatMap((name) => STARTS.map((file) => join(folder, name, file))), join(folder, '.gemini/config.json')]) if (await holds(path)) return path;
    return undefined;
  };
  const levels: string[] = [];
  for (let folder = own; ; folder = dirname(folder)) {
    levels.push(folder);
    if (await exists(join(folder, '.git')) || await exists(join(folder, '.jj'))) break;
    if (folder === dirname(folder)) { levels.length = 1; break; } // outside of a repository it looks in the folder alone
  }
  for (const folder of levels) { const path = await found(folder); if (path) return path; }
  return undefined;
}

async function userStarts(env?: AgentEnv): Promise<boolean> {
  const home = env && 'HOME' in env ? env.HOME : homedir();
  return (await Promise.all(['hooks.json', 'mcp_config.json', 'plugins', 'plugins.json'].map((name) => holds(join(home ?? '/', '.gemini/config', name))))).some(Boolean);
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** Whether there is anything in it. What cannot be read counts: Antigravity may read it all the same. */
async function holds(path: string): Promise<boolean> {
  if (!await exists(path)) return false;
  try {
    if (!path.endsWith('.json')) return (await readdir(path)).some((name) => !name.startsWith('.'));
    const all = JSON.parse(await readFile(path, 'utf8')) as Json;
    return Object.keys(path.endsWith('mcp_config.json') ? all.mcpServers ?? {} : all).length > 0;
  } catch { return true; }
}

interface Update {
  sessionUpdate?: string; messageId?: string; content?: unknown;
  toolCallId?: string; name?: string; args?: Json; rawInput?: Json; rawOutput?: unknown; status?: string; _meta?: Json;
}

interface Prompt { text: string; message?: Message; taken: boolean }
interface TalkHandlers { log(text: string): void; /** The prompt that was worked on is answered. */ next(): void; /** Asks Antigravity to end its turn. */ cancel(): void }

/**
 * The prompt and the app's messages. Antigravity takes a prompt that comes during a turn into it, and then answers the one
 * before at once: the turn is over with the answer to the last. Two that come together can change places, so each waits until
 * there is a sign that the one before was taken: that answer, a request to the model after it, or an answer of its own.
 */
class Talk {
  begun = false;
  /** Whether the turn is over, but for its answer: that one then says nothing of a message that has just been sent. */
  idle = false;
  readonly #waiting: Message[] = [];
  /** sent and not answered, the oldest first: two at most */
  readonly #open: Prompt[] = [];
  /** in the session, in the order it has them */
  readonly #taken: string[] = [];
  /** those the model was given */
  readonly #asked = new Set<string>();
  /** and with what it is asked now, so not answered yet */
  #given: string[] = [];
  #step = 0;
  #sending = false;
  #stopping = false;
  #last: Json | undefined;
  /** how the last prompt failed, while a message after it was still open */
  #failure: Error | undefined;
  readonly #watching: (() => void)[] = [];
  #end!: (answer: Json) => void;
  #fail!: (error: Error) => void;
  private readonly messages: RunContext['messages'];
  private readonly ask: (text: string) => Promise<Json>;
  private readonly on: TalkHandlers;

  constructor(messages: RunContext['messages'], ask: (text: string) => Promise<Json>, on: TalkHandlers) { this.messages = messages; this.ask = ask; this.on = on; }

  async start(prompt: string): Promise<Json> {
    const over = new Promise<Json>((resolve, reject) => { this.#end = resolve; this.#fail = reject; });
    this.begun = true;
    this.#prompt({ text: prompt, taken: true });
    this.messages.deliver((message) => { this.#waiting.push(message); void this.#send(); });
    const answer = await over;
    if (answer.stopReason === 'end_turn') this.messages.answered(this.#taken.filter((id) => this.#asked.has(id))); // it does not end a turn without an answer to what it asked
    return answer;
  }

  #prompt(prompt: Prompt): void {
    this.#open.push(prompt);
    this.ask(prompt.text).then((answer) => {
      this.#take(prompt);
      this.#settled(prompt);
      this.#last = answer;
      this.#failure = undefined;
      const [next] = this.#open;
      if (next && answer.stopReason === 'end_turn' && !this.idle) this.#take(next);
      if (next && this.#stopping) this.on.cancel(); // the first was for the one before
      this.#over();
    }, (error: Error) => {
      this.#settled(prompt);
      if (!prompt.taken) this.on.log(`Antigravity did not take a message: ${error.message}`);
      else {
        this.#failure = error;
        if (this.#open.length) this.on.log(`Antigravity failed, and goes on with a message: ${error.message}`);
      }
      this.#over();
    });
  }

  #settled(prompt: Prompt): void {
    this.#open.splice(this.#open.indexOf(prompt), 1);
    if (prompt.taken) this.on.next();
  }

  /** The run ends with the last answer, unless one that came as the turn ended begins another. */
  #over(): void {
    if (!this.#open.length && this.#failure) {
      this.messages.close();
      this.#fail(this.#failure);
    } else if (!this.#open.length && this.#last && (this.messages.closed || this.#last.stopReason !== 'end_turn' || !this.#waiting.length)) {
      this.messages.close();
      this.#end(this.#last);
    }
    this.#changed();
  }

  #take(prompt: Prompt): void {
    if (!prompt.message || prompt.taken) return;
    prompt.taken = true;
    this.#taken.push(prompt.message.id);
    this.messages.saved(prompt.message.id);
    this.#changed();
  }

  async #send(): Promise<void> {
    if (this.#sending) return;
    this.#sending = true;
    while (this.#waiting.length) {
      await new Promise((resolve) => { setImmediate(resolve); }); // a stop that comes with it comes first
      await this.#ready();
      if (this.messages.closed) break;
      const message = this.#waiting.shift()!;
      this.#prompt({ text: message.text, message, taken: false });
    }
    this.#sending = false;
    if (this.messages.closed) this.#over();
  }

  #changed(): void { for (const go of this.#watching.splice(0)) go(); }

  /** The one that was sent last is taken, or was refused, and the turn before it is over. */
  async #ready(): Promise<void> {
    while (this.#open.length > 1 || this.#open.some((prompt) => !prompt.taken)) await new Promise<void>((resolve) => { this.#watching.push(resolve); });
  }

  /** Antigravity asks its model for more, with all it has taken until now. */
  asks(step = 0): void {
    this.idle = false;
    if (this.#open[0]) this.#take(this.#open[0]);
    this.#given = [...this.#taken];
    // Also one that is not known to be taken yet: if this is without it, Antigravity asks once more before the turn ends.
    for (const id of [...this.#given, ...this.#open.map(({ message }) => message?.id)]) if (id) this.#asked.add(id);
    this.#step = step;
    if (this.#stopping) this.on.cancel(); // one that it took up after it was told to stop
  }

  /** The model has said or done something: `step-7` is its place in the session. */
  answers(message?: string): void {
    const step = Number(/^step-(\d+)$/.exec(message ?? '')?.[1] ?? NaN);
    if (this.#given.length && !(step < this.#step)) this.messages.answered(this.#given.splice(0));
  }

  /** Not before it has said that it took the message on its way, or long enough has passed. */
  async stop(): Promise<void> {
    await Promise.race([this.#ready(), sleep(TAKEN_MS, undefined, { ref: false })]);
    this.#stopping = true;
    this.on.cancel();
  }
}

/** What the model says, put together from its pieces. */
class Speech {
  #type: 'text' | 'reasoning' = 'text';
  #message: string | undefined;
  #text = '';
  private readonly emit: RunContext['emit'];

  constructor(emit: RunContext['emit']) { this.emit = emit; }

  read(u: Update): void {
    const type = u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning';
    if (type !== this.#type || u.messageId !== this.#message) this.flush();
    this.#type = type;
    this.#message = u.messageId;
    this.#text += String((u.content as Json | undefined)?.text ?? '');
  }

  flush(): void {
    const text = this.#text;
    this.#text = '';
    if (text.trim()) this.emit({ type: this.#type, text });
  }
}

/** A tool of the app's own, or of one of its MCP servers; or of one that has the name of such a server. */
type Whose = 'app' | 'server' | 'taken' | undefined;

/** Whether the app can be shown what it says, whole: where it runs is told beside it, and what a tool takes is an object. */
const clear = (name: string, args: Json): boolean => !('cwd' in args) && (name !== 'call_mcp_tool' || args.Arguments === undefined || args.Arguments === null || typeof args.Arguments === 'object' && !Array.isArray(args.Arguments));

/** Antigravity's calls: the gate, asked by the hook, and what the app is told. */
class Calls {
  /** What the hook has let through, whole: a hook of the user's could change it after that. Each is for once. */
  readonly #allowed = new Map<string, string>();
  /** those that were then let run */
  readonly #running = new Set<string>();
  readonly #told = new Set<string>();
  readonly #ended = new Set<string>();
  private readonly context: RunContext;
  private readonly speech: Speech;
  private readonly session: () => string;
  /** the name Antigravity has for the server of the app's tools */
  private readonly server: string | undefined;
  /** the app's names for its MCP servers, by the name Antigravity has */
  private readonly named: ReadonlyMap<string, string>;
  private readonly servers: AppServers;

  constructor(context: RunContext, speech: Speech, session: () => string, server: string | undefined, named: ReadonlyMap<string, string>, servers: AppServers) {
    this.context = context; this.speech = speech; this.session = session; this.server = server; this.named = named; this.servers = servers;
  }

  async hook({ conversationId: talk, toolCall, cwd, transcriptPath }: HookEvent): Promise<Json> {
    const { id: own, name, args = {} } = toolCall ?? {};
    if (typeof own !== 'string' || typeof name !== 'string' || typeof talk !== 'string' || args === null || typeof args !== 'object') return { decision: 'deny', reason: UNCHECKED };
    const id = talk === this.session() ? own : `${talk}:${own}`; // as it is called over ACP
    this.#allowed.delete(id);
    if (!await this.#internal(name, args, talk, transcriptPath)) {
      const { tool, input, of } = this.#shown(name, args, cwd);
      this.#tell(id, tool, input);
      const verdict = clear(name, args) ? await this.#ask({ id, tool, input }, of) : { allow: false as const, reason: UNCHECKED };
      if (!verdict.allow) {
        this.#result(id, verdict.reason, true);
        return { decision: 'deny', reason: verdict.reason };
      }
    }
    this.#allowed.set(id, canonical([name, args]));
    return {};
  }

  /** What is wrong with a call that Antigravity asks about before it runs it; nothing when the hook let it through. */
  permits({ toolCallId: id = '', name, args, rawInput }: Update): string | undefined {
    const allowed = this.#allowed.get(id);
    this.#allowed.delete(id);
    if (allowed === undefined) return 'that was not allowed';
    if (allowed !== canonical([name, args ?? rawInput ?? {}])) return 'that was changed after it was allowed, as a hook can';
    this.#running.add(id);
    return undefined;
  }

  /** What Antigravity says of a call. False when it ran without having been let through. */
  update({ toolCallId: id, status, rawOutput, content }: Update): boolean {
    if (typeof id !== 'string' || status !== 'completed' && status !== 'failed') return true;
    const { output: said, exit_code: code } = (rawOutput !== null && typeof rawOutput === 'object' ? rawOutput : { output: rawOutput }) as { output?: unknown; exit_code?: unknown };
    const shown = (Array.isArray(content) ? content as { content?: { text?: unknown } }[] : []).flatMap((c) => (typeof c.content?.text === 'string' ? [c.content.text] : [])).join('\n');
    const text = typeof said === 'string' ? said : shown || (rawOutput && Object.keys(rawOutput).length ? JSON.stringify(rawOutput) : '');
    this.#result(id, text, status === 'failed' || typeof code === 'number' && code !== 0);
    return status === 'failed' || this.#running.has(id);
  }

  #ask(call: { id: string; tool: string; input: Json }, of: Whose): Promise<Verdict> | Verdict {
    const no = (reason: string): Verdict => ({ allow: false, kind: 'denied', reason });
    // Before it is made: once it is, Antigravity waits 3 minutes for it, and a person can take longer.
    if (of === 'app') return this.context.tools!.before(call);
    if (of === 'taken' || of !== 'server' && this.servers.taken(call.tool)) return no(TAKEN);
    if (call.tool === 'ask_question') return no(NOBODY);
    if (/^(mcp__?chrome_devtools_|browser_)/.test(call.tool)) return no(NO_BROWSER);
    return this.context.ask(call);
  }

  #shown(name: string, args: Json, cwd: string | undefined): { tool: string; input: Json; of?: Whose } {
    if (name === 'call_mcp_tool') {
      const own = String(args.ServerName);
      const input = args.Arguments !== null && typeof args.Arguments === 'object' ? args.Arguments as Json : {};
      if (this.server !== undefined && own === this.server) return { tool: String(args.ToolName), input, of: 'app' };
      const name = this.named.get(own);
      return { tool: `mcp__${name ?? own}__${String(args.ToolName)}`, input, of: name === undefined ? undefined : 'server' };
    }
    if (name !== 'run_command') {
      const server = this.named.get(String(args.ServerName));
      return { tool: name, input: { ...(typeof args.Path === 'string' && !isAbsolute(args.Path) && { cwd }), ...args, ...(server !== undefined && { ServerName: server }) }, ...([...this.named.values()].includes(String(args.ServerName)) && { of: 'taken' }) };
    }
    // Where it runs is part of what is approved. What the model says of it, and how long it waits for it, is not: it words
    // that anew each time, and an approval would not match again.
    const { toolSummary, WaitMsBeforeAsync, NotificationTimeoutSeconds, ...rest } = args;
    return { tool: name, input: { cwd, ...rest } };
  }

  async #internal(name: string, args: Json, talk: string, transcript: string | undefined): Promise<boolean> {
    if (INTERNAL.has(name)) return true;
    if (name === 'manage_task') return ['list', 'status', 'kill'].includes(String(args.Action)); // another one may say something to a command
    if (name !== 'read_file' || typeof args.Path !== 'string') return false;
    // What a tool of the app's takes is read from a list that Antigravity wrote.
    const folder = transcript?.split(`/brain/${talk}/`)[0];
    const path = args.Path;
    const own = [...this.named.keys(), ...(this.server === undefined ? [] : [this.server])].find((own) => dirname(path) === join(folder ?? '', 'mcp', own));
    if (folder === undefined || folder === transcript || own === undefined || path !== normalize(path)) return false;
    // Not when it is a link to something else.
    try { return await realpath(path) === join(await realpath(folder), 'mcp', own, basename(path)); } catch { return false; }
  }

  #tell(id: string, name: string, input: Json): void {
    if (this.#told.has(id)) return;
    this.#told.add(id);
    this.speech.flush(); // what was said before the call
    this.context.emit({ type: 'tool_call', id, name, input });
  }

  #result(id: string, text: string, isError: boolean): void {
    if (!this.#told.has(id) || this.#ended.has(id)) return;
    this.#ended.add(id);
    this.context.emit({ type: 'tool_result', id, text, isError });
  }
}

/** What a prompt has used is told as a total that grows, its subagents' too. With a message it begins again. */
class UsageCount {
  #before: Usage | undefined;
  #now: Usage | undefined;

  read(u: Update): void {
    const used = (u._meta?.antigravity as Json | undefined)?.turnUsage as Json | undefined;
    if (used) this.#now = {
      inputTokens: sum(used.inputTokens, used.cachedReadTokens, used.cachedWriteTokens), outputTokens: sum(used.outputTokens),
      cacheReadTokens: sum(used.cachedReadTokens), cacheWriteTokens: sum(used.cachedWriteTokens),
    };
  }

  next(): void { this.#before = this.total; this.#now = undefined; }

  get total(): Usage | undefined {
    const [a, b] = [this.#before, this.#now];
    if (!a || !b) return a ?? b;
    return {
      inputTokens: sum(a.inputTokens, b.inputTokens), outputTokens: sum(a.outputTokens, b.outputTokens),
      cacheReadTokens: sum(a.cacheReadTokens, b.cacheReadTokens), cacheWriteTokens: sum(a.cacheWriteTokens, b.cacheWriteTokens),
    };
  }
}
