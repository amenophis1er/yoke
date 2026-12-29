import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID, type UUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HookCallback, ModelUsage, Options, Query, SDKAssistantMessage, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ask, find, pathWith } from './find.js';
import { canonical } from './gate.js';
import { AppServers, CALL_SECONDS, START_SECONDS } from './mcp-servers.js';
import { startProgram } from './process.js';
import { createRunner, model, SignInNeeded, type OpenSession, type RunContext } from './runner.js';
import { detected, reliable } from './tested.js';
import { toolsListed } from './tools-server.js';
import type { AgentEnv, AgentModel, Capabilities, Detected, Runner, RunnerOptions, Usage } from './types.js';

const CAN: Capabilities = { gate: 'every-call', resume: true, hostTools: true, usage: 'cost', send: true, readOnly: false, mcpServers: true };
/** Longer than a run lasts: the app decides how long a person may take, with its signal. */
const WAIT_SECONDS = 7 * 24 * 3600;
/** How long Claude Code has to write its session and end by itself, once the turn is over. */
const EXIT_MS = 2000;
/** How long it has to go on by itself once its last background task has ended. */
const WAKE_MS = 5000;
/**
 * Tools that wait for a person at the terminal, or for a time when the program is no longer there, and those that start
 * work the gate would not see: on another machine, or from a script.
 */
const NO_USE = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'RemoteTrigger', 'Workflow'];

type Json = Record<string, unknown>;

export function claudeCode(options: RunnerOptions = {}): Runner {
  return createRunner({ id: 'claude-code', can: CAN, open: (context) => open(context, options), models: (signal) => models(options, signal) });
}

export async function detectClaudeCode(env?: AgentEnv): Promise<Detected | undefined> {
  const path = await find('claude', env);
  if (!path) return undefined;
  const [version, login] = await Promise.all([ask(path, ['--version'], env), ask(path, ['auth', 'status'], env)]);
  const number = /\d+\.\d+\.\d+\S*/.exec(version.text)?.[0];
  if (!version.ok || !number) return undefined;
  return detected('claude-code', path, number, login.ok && /"loggedIn":\s*true/.test(login.text), CAN);
}

async function program(given: RunnerOptions) {
  const path = given.path ?? await find('claude', given.env);
  if (!path) throw new Error('Claude Code is not installed');
  const { query } = await import('@anthropic-ai/claude-agent-sdk').catch(() => {
    throw new Error('To run Claude Code, the app also needs the package @anthropic-ai/claude-agent-sdk');
  });
  return { path, query };
}

const environment = (path: string, { app, env }: RunnerOptions) => ({ ...process.env, ...env, PATH: pathWith(path, env), ...(app && { CLAUDE_AGENT_SDK_CLIENT_APP: [app.name, app.version].filter(Boolean).join('/') }) });

async function models(given: RunnerOptions, signal: AbortSignal): Promise<AgentModel[]> {
  const { path, query } = await program(given);
  signal.throwIfAborted(); // that took too long
  const abort = new AbortController();
  let close = async (): Promise<void> => {};
  async function* nothing(): AsyncGenerator<SDKUserMessage> { await once(abort.signal, 'abort').catch(() => {}); }
  const stop = () => { abort.abort(); void close(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const q = query({
      prompt: nothing(),
      options: {
        abortController: abort, pathToClaudeCodeExecutable: path, cwd: tmpdir(), env: environment(path, given),
        settingSources: [], strictMcpConfig: true, settings: { disableAllHooks: true }, settingsDelivery: 'initialize',
        spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
          const started = startProgram(command, args, { cwd: cwd ?? tmpdir(), env });
          started.child.stderr.resume();
          close = started.close;
          return started.child;
        },
      },
    });
    return (await q.supportedModels()).map((m) => model(m.value, m.displayName, m.value === 'default'));
  } finally {
    signal.removeEventListener('abort', stop);
    abort.abort();
    await close();
  }
}

async function open(context: RunContext, given: RunnerOptions): Promise<OpenSession> {
  const { options, tools, emit, signal, messages } = context;
  const { path, query } = await program(given);

  // No server of the user can pass for it, and so skip the gate: theirs are off, or else its name is new for each run. It is
  // the same otherwise, since the tools of an earlier run stay in the list of a session that goes on.
  const server = options.userSetup ? `yoke_${randomBytes(4).toString('hex')}` : 'yoke_tools';
  const servers = new AppServers(options.mcpServers);
  for (const value of servers.secrets) context.secret(value);
  const calls = new Calls(context, server, servers);
  const id = options.session ?? randomUUID();
  const prompt = randomUUID();

  // The prompt is held back until the gate has been checked. What follows it stays open until the turn is over: it is
  // also how Claude Code is told what the gate answers.
  let send!: () => void;
  const ready = new Promise<void>((resolve) => { send = resolve; });
  let hangUp!: () => void;
  const finished = new Promise<void>((resolve) => { hangUp = resolve; });
  const said: SDKUserMessage[] = [];
  let more = () => {};
  const user = (uuid: UUID, content: string): SDKUserMessage => ({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null });
  async function* input(): AsyncGenerator<SDKUserMessage> {
    await Promise.race([ready, finished]);
    yield user(prompt, options.prompt);
    for (;;) {
      while (said.length) yield said.shift()!;
      if (await Promise.race([finished.then(() => true), new Promise<void>((resolve) => { more = resolve; })])) return;
    }
  }

  const abort = new AbortController();
  const settings: Options['settings'] = {
    // The user's hooks, and those of their plugins, could change a call after it was allowed. The gate's own still runs.
    disableAllHooks: true,
    ...(options.userSetup ? {} : { autoMemoryEnabled: false }),
  };
  const q: Query = query({
    prompt: input(),
    options: {
      abortController: abort,
      pathToClaudeCodeExecutable: path,
      cwd: options.cwd,
      env: environment(path, given),
      model: options.model,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: options.systemPrompt },
      settingSources: options.userSetup ? ['user'] : [],
      strictMcpConfig: !options.userSetup,
      settings,
      settingsDelivery: 'initialize', // on the command line, other users of the machine could read them
      // The prompt is only words: typed at a terminal, `/name` runs things and `@file` reads one, without the gate.
      verbatimPrompts: true,
      extraArgs: { 'replay-user-messages': null }, // it then says when it takes up a message
      permissionMode: 'default',
      disallowedTools: NO_USE,
      // Its calls are asked about by the server itself.
      mcpServers: {
        ...(tools && { [server]: { type: 'http', url: tools.url, headers: { Authorization: `Bearer ${tools.token}` }, timeout: WAIT_SECONDS * 1000, alwaysLoad: true } }),
        ...Object.fromEntries([...servers.all].map(([own, { server: { command, args, env } }]) => [own, { type: 'stdio' as const, command, args, env, timeout: CALL_SECONDS * 1000, alwaysLoad: true }])),
      },
      hooks: {
        PreToolUse: [{ hooks: [calls.hook], timeout: WAIT_SECONDS, onFailure: 'block' }],
        // Commands in the text of a skill, which run as it loads.
        PreSkillShellCommand: [{ hooks: [calls.skillHook], timeout: WAIT_SECONDS, onFailure: 'block' }],
      },
      canUseTool: async (tool, asked, { toolUseID }) => (calls.allowed(toolUseID, tool, asked)
        ? { behavior: 'allow', updatedInput: asked }
        : { behavior: 'deny', message: 'This call could not be checked, so it was refused.' }),
      ...(options.session === undefined ? { sessionId: id } : { resume: id }),
      spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
        const program = startProgram(command, args, { cwd: cwd ?? options.cwd, env, servers: servers.all.size > 0, onExit: context.exited });
        context.cleanup(program.close);
        createInterface({ input: program.child.stderr }).on('line', (text) => { if (text.trim()) emit({ type: 'log', text }); });
        return program.child;
      },
    },
  });
  context.cleanup(() => { hangUp(); abort.abort(); });

  const about = await q.initializationResult();
  context.about({ version: about.claude_code_version });
  const others = await hooksOfPolicy(q);
  if (others) emit({ type: 'log', text: others });
  const asked = about.hooks_applied === true && about.hook_on_failure_supported === true && !others && reliable('claude-code', about.claude_code_version ?? '0');
  await started(q, servers, signal);
  const before = options.session === undefined ? {} : await usedBefore(q);

  const turn = new Turn(prompt, calls, context);
  return {
    id,
    gate: asked ? 'every-call' : 'partial',
    async start() {
      if (tools) await toolsListed(tools, 'Claude Code', signal, emit);
      send();
      messages.deliver(({ id, text }) => { said.push(user(id as UUID, text)); more(); });
      const read = (async () => { for await (const message of q) turn.read(message); })();
      // The SDK also throws what a failed turn already said in its result.
      const ended = read.catch((error: unknown) => { if (!turn.answered && !turn.failed) throw error; });
      await Promise.race([turn.over, ended]);
      hangUp();
      await Promise.race([ended, sleep(EXIT_MS, undefined, { ref: false })]);
      if (turn.stopping && turn.answered) return { status: 'stopped' };
      if (!turn.result || !(turn.answered || turn.failed)) throw new Error('Claude Code ended before it was done');
      const failure = turn.failure();
      if (failure && turn.signedOut) throw new SignInNeeded('Claude Code', turn.signedOut, failure.error, given.env);
      return failure ?? { status: 'success' };
    },
    used: () => before && turn.result && spent(turn.result, before),
    async stop() {
      if (!turn.stop()) return;
      if (!messages.waiting) return void await q.interrupt();
      // It would go on with the messages that wait, so they are cancelled too. Not in the SDK's types. When it had not begun,
      // that includes the prompt, and no result follows.
      const receipt = await (q.interrupt as (how: { cancelQueued: true }) => Promise<{ cancelled?: string[] } | undefined>).call(q, { cancelQueued: true });
      turn.interrupted(receipt?.cancelled?.includes(prompt) === true);
    },
  };
}

/** Waits for the app's MCP servers: without them the turn would start all the same. */
async function started(q: Query, servers: AppServers, signal: AbortSignal): Promise<void> {
  if (!servers.all.size) return;
  for (const end = Date.now() + START_SECONDS * 1000; ; await sleep(100, undefined, { signal })) {
    const all = await q.mcpServerStatus();
    const waited = [...servers.all].map(([own, { name }]) => ({ name, now: all.find((s) => s.name === own) })).filter(({ now }) => now?.status !== 'connected');
    if (!waited.length) return;
    const failed = waited.find(({ now }) => now && now.status !== 'pending') ?? (Date.now() > end ? waited[0] : undefined);
    if (failed) throw new Error(`The MCP server ${failed.name} did not start${failed.now?.error ? `: ${failed.now.error}` : ''}`);
  }
}

/** What Claude Code says during the turn, and when that turn is over. */
class Turn {
  readonly over: Promise<void>;
  /** the last one: each carries the totals so far */
  result: SDKResultMessage | undefined;
  stopping = false;
  #ended = false;
  #end!: () => void;
  /** it has answered, and only its background tasks are still running */
  #idle = false;
  #tasks: { description: string }[] = [];
  #timer: NodeJS.Timeout | undefined;
  #error: SDKAssistantMessage['error'];
  readonly #prompt: string;
  private readonly calls: Calls;
  private readonly emit: RunContext['emit'];
  private readonly about: RunContext['about'];
  private readonly messages: RunContext['messages'];
  private readonly counted: RunContext['counted'];

  constructor(prompt: string, calls: Calls, { emit, about, messages, counted }: RunContext) {
    this.#prompt = prompt;
    this.calls = calls;
    this.emit = emit;
    this.about = about;
    this.messages = messages;
    this.counted = counted;
    this.over = new Promise((resolve) => { this.#end = () => { this.#ended = true; messages.close(); resolve(); }; });
  }

  /** Whether its last result is the end of it, and not said while something still ran. */
  get answered(): boolean { return this.#ended; }

  /** Whether the last thing it did was to fail: it has not gone on with a message since. */
  get failed(): boolean { return this.#idle && this.result?.is_error === true; }

  /** What to do about it, when its last words were that it has no sign-in, or one that was refused. */
  get signedOut(): string | undefined {
    if (this.#error === 'authentication_failed') return 'run `claude auth login`';
    return this.#error === 'cloud_credential_error' ? 'renew the credentials of the cloud it is set up to use' : undefined;
  }

  /** Whether there is something to interrupt. */
  stop(): boolean {
    this.stopping = true;
    if (this.#idle && !this.messages.waiting) this.#end();
    return !this.#ended;
  }

  /** It has been, between two turns or before the first: no result follows. */
  interrupted(before: boolean): void { if (this.#idle || before) this.#end(); }

  read(m: SDKMessage): void {
    if (m.type === 'result') return this.#answered(m);
    if (m.type === 'system') {
      if (m.subtype === 'init') { this.about({ model: m.model }); this.#goesOn(); }
      if (m.subtype === 'background_tasks_changed') {
        this.#tasks = m.tasks;
        clearTimeout(this.#timer);
        // It then goes on with what they found. If it does not, there is nothing left to wait for.
        if (this.#idle && !m.tasks.length) this.#timer = setTimeout(() => { if (!this.messages.waiting) this.#end(); }, WAKE_MS);
      }
      return;
    }
    if (m.type !== 'assistant' && m.type !== 'user') return;
    if ('isReplay' in m && m.isReplay) return this.messages.saved(m.uuid); // one of the app's
    const main = m.parent_tool_use_id === null; // a subagent's words are not the answer
    if (m.type === 'assistant' && main) {
      this.#goesOn();
      this.#error = m.error;
      if (!m.error) this.messages.answered();
    }
    const { content } = m.message;
    if (typeof content === 'string') return;
    for (const part of content) {
      if (part.type === 'tool_use') this.calls.tell(part.id, part.name, part.input as Json);
      else if (part.type === 'tool_result') this.calls.told(part.tool_use_id, words(part.content), part.is_error === true);
      else if (m.type !== 'assistant' || !main || m.error) continue; // an error is told by the result
      else if (part.type === 'text' && part.text.trim()) this.emit({ type: 'text', text: part.text });
      else if (part.type === 'thinking' && part.thinking) this.emit({ type: 'reasoning', text: part.thinking });
    }
  }

  failure(): { status: 'limit' | 'error'; error: string } | undefined {
    const r = this.result!;
    if (r.subtype === 'success' && !r.is_error) return undefined;
    const error = (r.subtype === 'success' ? r.result : r.errors.join('; ')) || 'Claude Code failed without saying why';
    const limit = r.subtype === 'error_max_turns' || r.subtype === 'error_max_budget_usd' || this.#error === 'rate_limit' || this.#error === 'billing_error';
    return { status: limit ? 'limit' : 'error', error };
  }

  #answered(result: SDKResultMessage): void {
    // A session that goes on first closes what its last run left in the background, with a result of its own.
    const ours = this.result || result.user_message_uuid === this.#prompt || result.user_message_uuids?.includes(this.#prompt);
    if (!ours && !result.is_error && result.origin?.kind === 'task-notification') return;
    this.result = result;
    this.counted();
    this.#idle = true;
    // A message it had not taken up starts another turn, also after one that failed.
    if (!this.stopping && this.messages.waiting) {
      if (result.is_error) this.emit({ type: 'log', text: `This turn failed, and Claude Code goes on with the message it was sent: ${this.failure()!.error}` });
      return;
    }
    if (this.stopping || result.is_error || !this.#tasks.length) return this.#end();
    this.emit({ type: 'log', text: `Claude Code waits for what it started: ${this.#tasks.map((t) => t.description).join('; ')}` });
  }

  #goesOn(): void {
    this.#idle = false;
    clearTimeout(this.#timer);
  }
}

/** Claude Code's calls: the gate, asked by the hook, and what the app is told. */
class Calls {
  /** what the gate let through and has not ended yet */
  readonly #allowed = new Map<string, string>();
  readonly #open = new Set<string>();
  readonly #seen = new Set<string>();
  private readonly context: RunContext;
  private readonly server: string;
  private readonly servers: AppServers;

  constructor(context: RunContext, server: string, servers: AppServers) { this.context = context; this.server = `mcp__${server}__`; this.servers = servers; }

  readonly hook: HookCallback = async (event) => {
    const answer = (permissionDecision: 'allow' | 'deny', permissionDecisionReason?: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision, permissionDecisionReason } });
    if (event.hook_event_name !== 'PreToolUse') return {};
    const { tool_name: tool, tool_use_id: id, cwd } = event;
    const given = (event.tool_input ?? {}) as Json;
    this.tell(id, tool, given);
    if (!tool.startsWith(this.server)) { // the app's own: its server asks
      const verdict = tool === 'Agent' && given.isolation === 'remote'
        ? { allow: false as const, reason: 'Nothing can be run on another machine here.' }
        : await this.context.ask({ id, ...this.servers.shown(tool, asked(tool, given, cwd)) });
      if (!verdict.allow) {
        this.told(id, verdict.reason, true);
        return answer('deny', verdict.reason);
      }
    }
    this.#allowed.set(id, canonical([tool, given]));
    return answer('allow');
  };

  readonly skillHook: HookCallback = async (event) => {
    if (event.hook_event_name !== 'PreSkillShellCommand') return {};
    const { tool_name: tool, tool_use_id: id, tool_input: given, cwd } = event;
    this.tell(id, tool, given);
    const verdict = await this.context.ask({ id, tool, input: asked(tool, given, cwd) });
    // Its output goes into the skill's text, and is not told apart.
    this.told(id, verdict.allow ? '' : verdict.reason, !verdict.allow);
    return { hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: verdict.allow ? 'allow' : 'deny', permissionDecisionReason: verdict.allow ? undefined : verdict.reason } };
  };

  /** Claude Code asks once more about some calls, such as a change to its own settings: only for the same call. */
  allowed(id: string, tool: string, input: Json): boolean {
    return this.#allowed.get(id) === canonical([tool, input]);
  }

  /** The hook and the message both show a call, in either order. */
  tell(id: string, name: string, input: Json): void {
    if (this.#seen.has(id)) return;
    this.#seen.add(id);
    this.#open.add(id);
    const shown = this.servers.shown(name, input);
    this.context.emit({ type: 'tool_call', id, name: name.startsWith(this.server) ? name.slice(this.server.length) : shown.tool, input: shown.input });
  }

  told(id: string, text: string, isError: boolean): void {
    this.#allowed.delete(id);
    if (this.#open.delete(id)) this.context.emit({ type: 'tool_result', id, text, isError });
  }
}

/** The call as the gate sees it. */
function asked(tool: string, given: Json, cwd: string): Json {
  if (tool.startsWith('mcp__')) return given;
  // Where a command runs is part of what is approved, and Claude Code moves when a command does `cd`.
  const input = { cwd, ...given };
  // What the model says of a command, not what it does: worded anew each time, an approval would not match again.
  if (tool === 'Bash' || tool === 'PowerShell') delete (input as Json).description;
  return input;
}

function words(content: unknown): string {
  if (typeof content === 'string') return content;
  return ((content ?? []) as { type: string; text?: string }[]).map((c) => c.text ?? `[${c.type}]`).join('\n');
}

/**
 * What stands in the way of the gate: hooks an administrator has set for this machine. They still run, and one could
 * change a call after it was allowed. The SDK has this call but does not document it; without an answer, they may be there.
 */
async function hooksOfPolicy(q: Query): Promise<string | undefined> {
  try {
    const { hooks, policy } = await (q as unknown as { getHooksListing(): Promise<{ hooks: { disabled?: true }[]; policy: { policyHookCount: number; policyUnreadable?: true } }> }).getHooksListing();
    if (policy.policyHookCount === 0 && !policy.policyUnreadable && hooks.every((h) => h.disabled)) return undefined;
    return 'An administrator has set hooks for Claude Code on this machine: they could change a call after the gate allowed it';
  } catch {
    return 'Claude Code does not say whether an administrator has set hooks on this machine, which could change a call after the gate allowed it';
  }
}

/** Totals so far: a session that goes on carries those of its earlier runs. */
interface Totals { total_cost_usd?: number; modelUsage?: Record<string, Partial<ModelUsage>> }

/** What the session had used before this run; undefined when Claude Code does not say. */
async function usedBefore(q: Query): Promise<Totals | undefined> {
  try {
    const { session } = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    if (typeof session.total_cost_usd !== 'number' || !session.model_usage) return undefined;
    return { total_cost_usd: session.total_cost_usd, modelUsage: session.model_usage };
  } catch { return undefined; }
}

/** What this run used, subagents included. */
function spent(after: Totals, before: Totals): Usage {
  const total = (from: Totals, ...keys: ('inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens')[]) =>
    Object.values(from.modelUsage ?? {}).reduce((n, model) => n + keys.reduce((k, key) => k + (model[key] ?? 0), 0), 0);
  const added = (...keys: Parameters<typeof total> extends [Totals, ...infer K] ? K : never) => (after.modelUsage ? Math.max(0, total(after, ...keys) - total(before, ...keys)) : undefined);
  return {
    inputTokens: added('inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'), outputTokens: added('outputTokens'),
    cacheReadTokens: added('cacheReadInputTokens'), cacheWriteTokens: added('cacheCreationInputTokens'),
    costUsd: after.total_cost_usd === undefined ? undefined : Math.max(0, after.total_cost_usd - (before.total_cost_usd ?? 0)),
  };
}
