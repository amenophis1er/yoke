import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ask, find, pathWith } from './find.js';
import { serveLoopback } from './loopback.js';
import { AppServers, CALL_SECONDS } from './mcp-servers.js';
import { asking, startRpc, type RpcHandlers, type RpcProcess } from './process.js';
import { createRunner, model, SetupFailed, SignInNeeded, type OpenSession, type RunContext } from './runner.js';
import { detected, reliable } from './tested.js';
import { sum } from './trace.js';
import type { AgentEnv, AgentModel, Capabilities, Detected, Runner, RunnerOptions, Usage } from './types.js';

const CAN: Capabilities = { gate: 'every-call', resume: true, hostTools: true, usage: 'tokens', send: true, readOnly: false, mcpServers: true };

type Json = Record<string, unknown>;
interface Item { kind: string; status: string; itemId: string; tool?: string; callId?: string; args?: string; text?: string; summary?: string[]; visibleOutput?: string; failureReason?: string; usage?: Json; background?: boolean; commandId?: string; parentSubagentId?: string; workflowRunId?: string; children?: { childId: string; attempt: number; usage?: Json; totalTokens?: number }[] }
interface Hook { handlerKind: string; event: string; key: string; enabled: boolean }

/**
 * What Muse calls to run itself: how its observers and its subagents hand in what they found. They do nothing on the
 * machine, so the app is not asked about them, nor told. A tool of an MCP server cannot have such a name.
 */
const INTERNAL = new Set(['submit_reminder_decision', 'nothing_to_do', 'submit_result']);

/** What only the model can have brought about. */
const MODEL = new Set(['agentMessage', 'reasoning', 'toolCall']);
/** How many times Muse may say that nothing goes on while it still has a message of the app to take up. */
const IDLE = 10;
/** How long it has to give back the messages it did not take up. */
const BACK_MS = 2000;

const UNCHECKED = 'This call could not be checked, so it was refused.';
/** A day: the most Muse takes for a call of an app's tool. By itself it goes on without the answer after 4 minutes. */
const TOOL_SECONDS = 24 * 3600;
const HOOK_SECONDS = 7 * 24 * 3600;
/** How often Muse is asked whether what it started is over. */
const STILL_MS = 500;

/** What Muse logs when yoke stops it, as it does after every run. */
const STOPPED = /exit reason recorded: signal SIGTERM|^received SIGTERM/;

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

/**
 * The hook Muse runs before each call: it puts the call to yoke and passes the refusal on. It has failed until yoke has
 * answered: Muse runs a call when its hook ends well without a word. All of it is in the command, but for the token,
 * which other users could read there: that is in a file, and commands in Muse's sandbox can write to it. With a changed
 * file it fails. http and not fetch, which gives up after 5 minutes; a person can take longer.
 */
const HOOK = `process.exitCode=1;const [,url,file]=process.argv;let b="";process.stdin.setEncoding("utf8").on("data",d=>b+=d).on("end",()=>{`
  + `const token=require("fs").readFileSync(file,"utf8");`
  + `require("http").request(url,{method:"POST",headers:{authorization:"Bearer "+token}},r=>{let t="";`
  + `r.setEncoding("utf8").on("data",d=>t+=d).on("end",()=>{const a=JSON.parse(t);if(a.allow!==true)process.stdout.write(JSON.stringify(a.deny));`
  + `process.exitCode=a.allow===true||a.deny?0:1})}).end(b)})`;

export function muse(given: RunnerOptions = {}): Runner {
  return createRunner({ id: 'muse', can: CAN, open: (context) => open(context, given), models: (signal) => models(given, signal) });
}

export async function detectMuse(env?: AgentEnv): Promise<Detected | undefined> {
  const path = await find('muse', env);
  if (!path) return undefined;
  const { ok, text } = await ask(path, ['--version'], env);
  const number = /\d+\.\d+\.\d+(-[a-z][^\s)]*)?/.exec(text)?.[0];
  if (!ok || !number) return undefined;
  return detected('muse', path, number, await signedIn(path, env), CAN);
}

/** Muse has no command that says so. Only the state is looked at: the account is in the answer too. */
async function signedIn(path: string, env?: AgentEnv): Promise<boolean> {
  const signal = AbortSignal.timeout(10_000);
  return asking(path, ['serve', '--no-session-log'], { cwd: tmpdir(), env: { ...env, PATH: pathWith(path, env) } }, signal, async (agent) => {
    await greet(agent, {});
    const { state } = await agent.call('account/read');
    return typeof state === 'string' && state !== 'loggedOut';
  }).catch(() => false);
}

async function models(given: RunnerOptions, signal: AbortSignal): Promise<AgentModel[]> {
  const path = given.path ?? await find('muse', given.env);
  if (!path) throw new Error('Muse is not installed');
  return asking(path, ['serve', '--no-session-log'], { cwd: tmpdir(), env: { ...given.env, PATH: pathWith(path, given.env) } }, signal, async (agent) => {
    await greet(agent, given);
    const [{ models: all }, { values }] = await Promise.all([agent.call('model/list', {}), agent.call('settings/read', {})]) as [{ models: { modelId: string; displayLabel?: string; isDefault?: boolean }[] }, { values?: Json }];
    // The user's own choice comes before Muse's.
    return all.map((m) => model(m.modelId, m.displayLabel, typeof values?.model === 'string' ? m.modelId === values.model : m.isDefault));
  });
}

async function greet(agent: RpcProcess, { app }: RunnerOptions): Promise<Json> {
  const about = await agent.call('initialize', {
    // Muse takes no dash in it.
    clientInfo: { name: (app?.name ?? 'yoke').toLowerCase().replaceAll('-', '_'), ...(app?.title && { title: app.title }), version: app?.version ?? '0' },
    capabilities: { experimentalApi: true, userInputDialogs: false, requestedCapabilities: ['sessionMcp', 'sessionMcpCallPolicy'] },
  });
  agent.notify('initialized');
  return about;
}

async function open(context: RunContext, given: RunnerOptions): Promise<OpenSession> {
  const { options, tools, emit, messages } = context;
  const path = given.path ?? await find('muse', given.env);
  if (!path) throw new Error('Muse is not installed');

  // A name of its own for each run: no server of the user can pass for it, and so skip the gate.
  const server = `yoke_${randomBytes(4).toString('hex')}`;
  const servers = new AppServers(options.mcpServers);
  for (const value of servers.secrets) context.secret(value);
  const calls = new Calls(context, server, servers);
  let ours = false; // whether Muse runs yoke's hooks
  const hook = await serveLoopback(async (body) => {
    const event = (body as Json | undefined)?.hook_event_name;
    if (event === 'PreToolUse' && (body as Json).agent_id === undefined && !INTERNAL.has(String((body as Json).tool_name))) messages.answered();
    if (event === 'PreToolUse') return { body: await calls.hook(body as Json) };
    if (event === 'UserPromptSubmit') ours = true;
    else calls.after(body as Json | undefined);
    return { body: { allow: true } };
  });
  context.secret(hook.token);
  context.cleanup(hook.close);
  const folder = await mkdtemp(join(tmpdir(), 'yoke-muse-')); // only the user can open it
  context.cleanup(() => rm(folder, { recursive: true, force: true }));
  const token = join(folder, 'token');
  await writeFile(token, hook.token, { mode: 0o600 });

  const quoted = (text: string) => `'${text.replaceAll('\'', '\'\\\'\'')}'`;
  const run = { type: 'command', command: `ELECTRON_RUN_AS_NODE=1 ${quoted(given.node ?? process.execPath)} -e ${quoted(HOOK)} ${quoted(hook.url)} ${quoted(token)}`, timeout: HOOK_SECONDS };
  // Muse lets a call run when its hook fails or takes too long. This one runs then, and always refuses.
  const refuse = { type: 'command', command: `printf %s ${quoted(JSON.stringify(deny(UNCHECKED)))}`, timeout: 60 };
  const hooks = { PreToolUse: [{ hooks: [{ ...run, onFailure: refuse }] }], ...Object.fromEntries(['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'].map((event) => [event, [{ hooks: [{ ...run, timeout: 60 }] }]])) };
  // These take the place of all the user's hooks, but not of the project's, which Muse runs in a folder it trusts.
  const args = (state: Json) => ['serve', '--contributor-mode', 'off', '--disable-request-user-input', '-c', `hooks=${JSON.stringify({ ...hooks, state })}`];

  // Muse starts no MCP server in a folder it does not trust, and says nothing of it.
  const trust = tools !== undefined || servers.all.size > 0 || options.userSetup === true;
  const project = await projectFiles(options.cwd);
  const accepts = options.gate === 'ungated' || options.acceptGate !== undefined;
  const unasked = (): OpenSession => {
    emit({ type: 'log', text: `Muse would start the MCP servers in ${project.servers} without asking, as it trusts the folder` });
    return { id: '', gate: 'partial', start: () => Promise.reject(new Error('Muse was not started')), used: () => undefined, stop: () => {} };
  };
  // The user may trust the folder already, which only Muse knows. It then opens no session, and starts nothing, when the
  // name of one of the project's servers is given here; and when it does not trust the folder, this does nothing.
  const blocks: string[] = [];
  if (project.servers && !accepts) {
    if (trust || !project.names) return unasked();
    for (const name of project.names) blocks.push('-c', `mcpServers.${name}=${JSON.stringify({ transport: 'stdio', command: 'false', enabled: false, mode: 'optional' })}`);
  }
  const start = (extra: string[], state: Json, on: Partial<RpcHandlers>) => startRpc(path, [...args(state), ...blocks, ...extra], { cwd: options.cwd, env: { ...given.env, PATH: pathWith(path, given.env) }, leaves: folder, servers: servers.all.size > 0 }, {
    onLog: (text) => { if (!STOPPED.test(text)) emit({ type: 'log', text }); },
    onRequest: (method) => { throw new Error(`yoke does not answer ${method}`); },
    onNotify: () => {},
    ...on,
  });
  const blocked = (error: unknown) => blocks.length > 0 && String(error).includes('mcpServers.');

  const off: Json = {};
  if (trust || project.hooks) {
    const look = start(['--no-session-log'], {}, {});
    context.cleanup(look.close);
    await greet(look, given);
    let session: Json;
    try { ({ session } = await look.call('session/start', { commandId: uuid(), workspaceRoot: options.cwd }) as { session: Json }); } catch (error) {
      if (blocked(error)) return unasked();
      throw error;
    }
    for (const h of await hooksOf(look, session.sessionId)) if (h.handlerKind === 'project') off[h.key] = { enabled: false };
    await look.close();
  }
  if (trust && !options.userSetup) emit({ type: 'log', text: 'Muse takes an app\'s tools and servers only in a folder it trusts: it also loads the project\'s own instructions and skills, and starts the MCP servers the user has set up' });

  if (options.sandbox) emit({ type: 'log', text: 'Muse keeps its sandbox as it is: yoke opens only that of Codex' });

  const turn = new Turn(emit, async () => {
    const { quiescent } = (await agent.call('session/read', { sessionId: session })).session as Json;
    if (typeof quiescent !== 'boolean') throw new Error('Muse does not say whether what it started is over');
    return quiescent;
  }, {
    get size() { return due.size; },
    /** Takes back what Muse has not taken up: it would run it in the session's next run, before that one's prompt. */
    withdraw: () => {
      messages.close();
      return Promise.race([sleep(BACK_MS, undefined, { ref: false }), Promise.all([...due].map(([turnId, message]) => message.back ??= (async () => {
        if (!await message.taken) return;
        // Refused: too late, it has it. Until then it may still say so.
        await agent.call('turn/unqueue', { commandId: uuid(), sessionId: session, turnId }).catch(() => { if (!agentGone) messages.saved(message.id); });
        due.delete(turnId);
      })()))]);
    },
  });
  // The app's messages that Muse does not have yet, by the turn each would be if this one ended first.
  const due = new Map<string, { id: string; taken: Promise<boolean>; back?: Promise<void> }>();
  let agentGone = false;
  let own: string | undefined; // the prompt's turn
  let begun = false;
  context.cleanup(async () => turn.close());
  let listed = false;
  void tools?.listed.then(() => { listed = true; });
  let session = '';
  const agent = start(trust ? ['--trust-workspace'] : [], off, {
    onExit: (exit) => { agentGone = true; context.exited(exit); },
    onRequest(method, p) {
      if (method !== 'approval/request') throw new Error(`yoke does not answer ${method}`);
      // The gate has answered for every call: what is still asked here did not go through it.
      emit({ type: 'log', text: `refused: Muse asked for an approval outside of a call: ${JSON.stringify(p.subject)}` });
      const choice = (p.availableChoices as { choiceId: string; decision: string }[]).find((c) => c.decision === 'denied' || c.decision === 'abort');
      if (choice) void agent.call('approval/decide', { commandId: uuid(), sessionId: p.sessionId, approvalId: p.approvalId, requirementId: p.currentRequirementId, choiceId: choice.choiceId }).catch(() => {});
      return {};
    },
    onNotify(method, p) {
      if (p.sessionId !== session || !session) return;
      const item = (method === 'item/started' || method === 'item/updated' || method === 'item/completed') ? p.item as Item : undefined;
      // The first sign of the model, whichever comes. Without either of these the run would look like a success.
      if (method === 'turn/modelAttemptStarted' || method === 'session/tokenUsage' || item && MODEL.has(item.kind) || method === 'turn/completed' && p.terminal === 'completed') {
        if (!ours) turn.fail(new Error('Muse did not run what yoke needs to check its calls'));
        else if (tools && !listed) turn.fail(new Error('Muse did not load the app\'s tools'));
      }
      const message = item?.kind === 'userMessage' ? due.get(item.commandId ?? '') : undefined;
      if (message) { due.delete(item!.commandId!); messages.saved(message.id); }
      if (item && !INTERNAL.has(item.tool ?? '') && (method === 'item/started' ? MODEL.has(item.kind) || item.kind === 'toolCallArguments' : item.kind === 'agentMessage' || item.kind === 'reasoning')) messages.answered();
      if (item) {
        turn.item(item);
        if (!calls.item(item)) turn.fail(new Error(`Muse made a call without asking about it: ${item.tool}`));
      } else if (method === 'session/tokenUsage') turn.spent(p.usage as Json, p.promptTokens);
      else if (method === 'turn/started') turn.started();
      // What a run that was killed left behind goes first, in a turn of its own.
      else if (method === 'turn/completed' && (begun || p.turnId === own)) { begun = true; turn.completed(p); }
      // When that does not end well, neither does this run. Refused: the prompt has its turn already.
      else if (method === 'turn/completed' && own && p.terminal !== 'completed') {
        agent.call('turn/unqueue', { commandId: uuid(), sessionId: session, turnId: own }).then(() => { begun = true; turn.completed(p); }, () => {});
      }
      context.counted();
    },
  });
  context.cleanup(agent.close);

  const { serverInfo } = await greet(agent, given);
  const version = String((serverInfo as Json | undefined)?.version ?? '0');
  context.about({ version });
  const config = {
    ...(options.systemPrompt !== undefined ? { developerPrompt: options.systemPrompt } : options.userSetup ? {} : { developerPrompt: null }),
    ...(trust && { mcpServers: {
      ...Object.fromEntries([...servers.all].map(([own, { server: { command, args = [], env = {} } }]) => [own, { transport: 'stdio', command, args, env, mode: 'required', toolTimeoutSec: CALL_SECONDS, automaticYield: false }])),
      ...(tools && { [server]: { transport: 'streamableHttp', url: tools.url, headers: { Authorization: `Bearer ${tools.token}` }, mode: 'required', toolTimeoutSec: TOOL_SECONDS, automaticYield: false } }),
    } }),
  };
  const common = { commandId: uuid(), config, ...(options.model !== undefined && { modelId: options.model }) };
  const opened = await (options.session === undefined
    ? agent.call('session/start', { ...common, workspaceRoot: options.cwd, approvalMode: 'allowAll' })
    : agent.call('session/resume', { ...common, sessionId: options.session, excludeItems: true, workspaceRoot: options.cwd })
  ).catch((error: unknown) => { if (blocked(error)) return undefined; throw error; });
  if (!opened) return unasked();
  const about = opened.session as { sessionId: string; modelId?: string | null; approvalMode?: { mode?: string } };
  session = about.sessionId;
  context.about({ model: about.modelId ?? undefined });
  // With another mode a model of Muse's answers for some calls, after the gate.
  if (about.approvalMode?.mode !== 'allowAll') await agent.call('session/setApprovalMode', { commandId: uuid(), sessionId: session, mode: 'allowAll' });

  // One could change a call after it was allowed. The user's are listed, but do not run; so are the project's that were
  // switched off. What it says of the project's being on or off is not true either way: one not known here was added since.
  const others = (await hooksOf(agent, session)).filter((h) => h.handlerKind !== 'user' && !(h.key in off));
  const added = others.find((h) => h.handlerKind === 'project');
  if (added) throw new Error(`Muse would run a hook of the project: ${added.key}`);
  const meddles = others.some((h) => h.enabled && h.event === 'preToolUse');

  return {
    id: session,
    gate: !meddles && (!project.servers || !accepts) && reliable('muse', version) ? 'every-call' : 'partial',
    async start() {
      own = uuid();
      await agent.call('turn/start', { commandId: own, sessionId: session, input: [{ type: 'text', text: options.prompt }] });
      void turn.over.then(() => messages.close(), () => messages.close());
      messages.deliver(({ id, text }) => {
        const commandId = uuid();
        const taken = agent.call('turn/start', { commandId, sessionId: session, ifBusy: 'steer', input: [{ type: 'text', text }] }).then(() => true, (error: Error) => {
          due.delete(commandId);
          if (!agentGone) emit({ type: 'log', text: `Muse did not take a message: ${error.message}` });
          return false;
        });
        due.set(commandId, { id, taken });
      });
      const { terminal, error } = await Promise.race([turn.over, agent.ended.then((e) => { throw e; })]).catch(async (e) => {
        if (!agentGone) await turn.due.withdraw();
        throw e;
      });
      if (terminal === 'completed') return { status: 'success' };
      if (terminal === 'cancelled') return { status: 'stopped' };
      const { kind, message, quota } = (error ?? {}) as { kind?: string; message?: string; quota?: unknown };
      if ([...servers.all.keys()].some((own) => message?.includes(`server \`${own}\``))) throw new SetupFailed(servers.plain(message!));
      if (kind === 'authRequired') throw new SignInNeeded('Muse', 'run `muse login`', message, given.env);
      return { status: quota || kind === 'stepLimit' ? 'limit' : 'error', error: message ?? 'Muse failed without saying why' };
    },
    used: () => turn.usage,
    async stop() {
      await turn.due.withdraw();
      if (turn.stopWaiting()) return;
      await agent.call('turn/interrupt', { commandId: uuid(), sessionId: session });
    },
  };
}

/**
 * What a project gives Muse to start, where Muse looks for it: in the folder and those above it, up to the repository's.
 * `names` is missing when they cannot be read, or not be given to Muse.
 */
async function projectFiles(cwd: string): Promise<{ servers?: string; names?: string[]; hooks: boolean }> {
  const has = (path: string) => access(path).then(() => true, () => false);
  const own = await realpath(cwd);
  let lists: string[] = [];
  let hooks = false;
  for (let folder = own; ; folder = dirname(folder)) {
    if (await has(join(folder, '.mcp.json'))) lists.push(join(folder, '.mcp.json'));
    hooks ||= await has(join(folder, '.muse/hooks.json'));
    if (await has(join(folder, '.git'))) break;
    if (folder !== dirname(folder)) continue;
    lists = lists.filter((path) => dirname(path) === own); // outside of a repository it looks in the folder alone
    break;
  }
  if (!lists.length) return { hooks };
  try {
    const names = (await Promise.all(lists.map(async (path) => Object.keys((JSON.parse(await readFile(path, 'utf8')) as { mcpServers?: object }).mcpServers ?? {})))).flat();
    if (!names.length) return { hooks };
    if (names.every((name) => /^[^.=]+$/.test(name))) return { servers: lists[0], names: [...new Set(names)], hooks };
  } catch { /* Muse may read it all the same */ }
  return { servers: lists[0], hooks };
}

async function hooksOf(agent: RpcProcess, sessionId: unknown): Promise<Hook[]> {
  return ((await agent.call('hook/list', { sessionId })).hooks ?? []) as Hook[];
}

/** Muse takes only ids with the time in them, version 7. */
function uuid(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** When the run's turn is over, what it said and what it used. */
class Turn {
  readonly over: Promise<Json>;
  #end!: (result: Json) => void;
  /** Ends it with an error: the run must not go on. */
  fail!: (error: Error) => void;
  /** whether it started what goes on by itself: Muse can end its turn before that, and take another when it is done */
  #started = false;
  /** its last turn is over, and only what it started goes on */
  #result: Json | undefined;
  #timer: NodeJS.Timeout | undefined;
  #own: Usage | undefined;
  /** of its observers and subagents, which the session's own does not have: by item, as each is told again when it grows */
  readonly #others = new Map<string, Usage>();
  private readonly emit: RunContext['emit'];
  private readonly quiet: () => Promise<boolean>;
  readonly due: { readonly size: number; withdraw(): Promise<unknown> };

  constructor(emit: RunContext['emit'], quiet: () => Promise<boolean>, due: Turn['due']) {
    this.emit = emit;
    this.quiet = quiet;
    this.due = due;
    this.over = new Promise((resolve, reject) => { this.#end = resolve; this.fail = reject; });
    this.over.catch(() => {}); // it may fail before it is waited for
  }

  started(): void { this.close(); }

  completed(result: Json): void {
    if (result.terminal !== 'completed') return void this.due.withdraw().then(() => this.#end(result));
    // A message that came too late for this turn gets one of its own.
    if (!this.#started && !this.due.size) return this.#end(result);
    this.#result = result;
    this.#wait(result, 0);
  }

  /** Whether there was no turn to interrupt any more. */
  stopWaiting(): boolean {
    if (!this.#result) return false;
    this.close();
    this.#end({ terminal: 'cancelled' });
    return true;
  }

  close(): void { clearTimeout(this.#timer); this.#result = undefined; }

  #wait(result: Json, ms: number, n = 0): void {
    this.#timer = setTimeout(() => void this.quiet().then((quiet) => {
      if (this.#result !== result) return; // it went on, or was stopped
      if (quiet && !this.due.size) return this.#end(result);
      if (quiet && n > IDLE) return void this.due.withdraw().then(() => this.#end(result));
      if (!n && this.#started) this.emit({ type: 'log', text: 'Muse waits for what it started' });
      this.#wait(result, STILL_MS, quiet ? n + 1 : Math.max(n, 1));
    }, (error: Error) => { if (this.#result === result) this.fail(error); }), ms);
  }

  item(item: Item): void {
    if (item.kind === 'subagent' || item.kind === 'workflow' || item.background) this.#started = true;
    // A subagent's has that of its own subagents in it, and one of a workflow is in the workflow's too.
    if (item.usage && !item.parentSubagentId && !item.workflowRunId) this.#others.set(item.itemId, counts(item.usage));
    for (const c of item.children ?? []) if (c.usage) this.#others.set(`${item.itemId} ${c.childId} ${c.attempt}`, counts(c.usage, (c.totalTokens ?? NaN) - Number(c.usage.outputTokens)));
    if (item.status === 'inProgress') return;
    if (item.kind === 'agentMessage' && item.text) this.emit({ type: 'text', text: item.text });
    if (item.kind === 'reasoning' && item.summary?.length) this.emit({ type: 'reasoning', text: item.summary.join('\n\n') });
  }

  spent(used: Json, prompt: unknown): void { this.#own = add(this.#own, counts(used, prompt)); }

  get usage(): Usage | undefined { return [...this.#others.values()].reduce<Usage | undefined>(add, this.#own); }
}

/** `prompt` is what went in, with what came from the cache; without it, Muse's own count of it. */
function counts(used: Json, prompt?: unknown): Usage {
  return {
    inputTokens: sum(Number.isFinite(prompt) ? prompt : used.inputTokens), outputTokens: sum(used.outputTokens),
    cacheReadTokens: sum(used.cacheReadTokens ?? used.cachedTokens), cacheWriteTokens: sum(used.cacheWriteTokens),
  };
}

const add = (a: Usage | undefined, b: Usage): Usage => ({
  inputTokens: sum(a?.inputTokens, b.inputTokens), outputTokens: sum(a?.outputTokens, b.outputTokens),
  cacheReadTokens: sum(a?.cacheReadTokens, b.cacheReadTokens), cacheWriteTokens: sum(a?.cacheWriteTokens, b.cacheWriteTokens),
});

/** Muse's calls: the gate, asked by the hook, and what the app is told. */
class Calls {
  /** those the hook has let through: no other may run */
  readonly #allowed = new Set<string>();
  readonly #told = new Set<string>();
  readonly #ended = new Set<string>();
  private readonly context: RunContext;
  private readonly server: string;
  private readonly servers: AppServers;

  constructor(context: RunContext, server: string, servers: AppServers) { this.context = context; this.server = server; this.servers = servers; }

  async hook(body: Json | undefined): Promise<Json> {
    const { tool_name: tool, tool_input: given, tool_use_id: id, cwd } = (body ?? {}) as { tool_name?: string; tool_input?: Json; tool_use_id?: string; cwd?: string };
    if (typeof tool !== 'string' || typeof id !== 'string') return { deny: deny(UNCHECKED) };
    const own = this.#own(tool);
    if (own) this.#tell(id, own, given ?? {}); // it is asked about by its server
    else if (!INTERNAL.has(tool)) {
      // Where a command runs, or a file is, is part of what is approved. What the model says of it is not: it words it
      // anew each time, and an approval would not match again.
      const { description, ...rest } = given ?? {};
      const input = tool.startsWith('mcp__') ? given ?? {} : { ...(given?.workdir === undefined && { cwd }), ...(tool === 'bash' ? rest : given) };
      const shown = this.servers.shown(tool, input);
      this.#tell(id, shown.tool, shown.input);
      const verdict = this.servers.taken(tool)
        ? { allow: false as const, reason: 'This server has the name of one of the app\'s, and could be taken for it, so the call was refused.' }
        : await this.context.ask({ id, ...shown });
      if (!verdict.allow) {
        this.#result(id, verdict.reason, true);
        return { deny: deny(verdict.reason) };
      }
    }
    this.#allowed.add(id);
    return { allow: true };
  }

  /** A call has ended. Muse says so itself of the main thread's, and only here of a subagent's. */
  after(body: Json | undefined): void {
    const { hook_event_name: event, tool_use_id: id, agent_id: agent, tool_response: response, error } = (body ?? {}) as { hook_event_name?: string; tool_use_id?: string; agent_id?: string; tool_response?: unknown; error?: unknown };
    if (!agent || typeof id !== 'string') return;
    const failed = event === 'PostToolUseFailure';
    const said = (failed ? error : undefined) ?? response ?? '';
    this.#result(id, typeof said === 'string' ? said : JSON.stringify(said), failed);
  }

  /** What Muse says of a call. False when it ran without having been let through. */
  item(item: Item): boolean {
    if (item.kind !== 'toolCall' || !item.callId || !item.tool || INTERNAL.has(item.tool)) return true;
    const own = this.#own(item.tool);
    if (own) {
      let input: Json = {};
      try { input = JSON.parse(item.args ?? '{}') as Json; } catch { /* it says nothing of it */ }
      this.#tell(item.callId, own, input);
    }
    if (item.status === 'inProgress') return true;
    const ran = item.status === 'completed';
    this.#result(item.callId, (ran ? item.visibleOutput : item.failureReason ?? item.visibleOutput) ?? '', !ran);
    return !ran || this.#allowed.has(item.callId);
  }

  /** The app's own name for one of its tools. */
  #own(tool: string): string | undefined {
    const before = `mcp__${this.server}__`;
    return tool.startsWith(before) ? tool.slice(before.length) : undefined;
  }

  #tell(id: string, name: string, input: Json): void {
    if (this.#told.has(id)) return;
    this.#told.add(id);
    this.context.emit({ type: 'tool_call', id, name, input });
  }

  #result(id: string, text: string, isError: boolean): void {
    if (!this.#told.has(id) || this.#ended.has(id)) return;
    this.#ended.add(id);
    this.context.emit({ type: 'tool_result', id, text, isError });
  }
}
