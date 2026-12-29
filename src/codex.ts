import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { canonical, message, type Verdict } from './gate.js';
import { serveLoopback } from './loopback.js';
import { ask, find, pathWith } from './find.js';
import { AppServers, CALL_SECONDS, START_SECONDS } from './mcp-servers.js';
import { asking, startRpc, type RpcProcess } from './process.js';
import { createRunner, model, SignInNeeded, type OpenSession, type RunContext } from './runner.js';
import { detected, reliable } from './tested.js';
import { toolsListed } from './tools-server.js';
import { sum } from './trace.js';
import type { AgentEnv, AgentModel, Capabilities, Detected, Runner, RunnerOptions, RunOptions, Usage } from './types.js';

const CAN: Capabilities = { gate: 'every-call', resume: true, hostTools: true, usage: 'tokens', send: true, readOnly: true, mcpServers: true };

type Json = Record<string, unknown>;
interface Item extends Json { id: string; type: string; status?: string }

/**
 * The hook Codex runs before each call: it puts the call to yoke and passes the refusal on. Written on the command line,
 * so that it survives an app being bundled. No single quotes in it. http and not fetch, which gives up after 5 minutes;
 * a person can take longer. ELECTRON_RUN_AS_NODE: the app's program may be Electron.
 */
const HOOK = `let b="";process.stdin.setEncoding("utf8").on("data",d=>b+=d).on("end",()=>{const e=process.env;`
  + `require("http").request(e.YOKE_HOOK_URL,{method:"POST",headers:{authorization:"Bearer "+e.YOKE_HOOK_TOKEN}},r=>{let t="";`
  + `r.setEncoding("utf8").on("data",d=>t+=d).on("end",()=>{const a=JSON.parse(t);if(a.allow===true)return;`
  + `process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:String(a.reason)}}))})})`
  + `.on("error",()=>process.exit(1)).end(b)})`;
const hookCommand = (node: string) => `ELECTRON_RUN_AS_NODE=1 '${node.replaceAll('\'', '\'\\\'\'')}' -e '${HOOK}'`;
const READ_ONLY = 'This run is read-only: no file can be changed, and nothing can run outside the sandbox.';
/** Longer than a run lasts: the app decides how long a person may take, with its signal. */
const HOOK_SECONDS = 7 * 24 * 3600;

export function codex(options: RunnerOptions = {}): Runner {
  return createRunner({ id: 'codex', can: CAN, open: (context) => open(context, options), models: (signal) => models(options, signal) });
}

export async function detectCodex(env?: AgentEnv): Promise<Detected | undefined> {
  const path = await find('codex', env);
  if (!path) return undefined;
  const [version, login] = await Promise.all([ask(path, ['--version'], env), ask(path, ['login', 'status'], env)]);
  const number = /\d+\.\d+\.\d+\S*/.exec(version.text)?.[0];
  if (!version.ok || !number) return undefined;
  return detected('codex', path, number, login.ok, CAN);
}

async function greet(agent: RpcProcess, { app }: RunnerOptions): Promise<Json> {
  const about = await agent.call('initialize', {
    clientInfo: { name: app?.name ?? 'yoke', title: app?.title ?? null, version: app?.version ?? '0' }, capabilities: { experimentalApi: true, requestAttestation: false },
  });
  agent.notify('initialized');
  return about;
}

async function models(given: RunnerOptions, signal: AbortSignal): Promise<AgentModel[]> {
  const path = given.path ?? await find('codex', given.env);
  if (!path) throw new Error('Codex is not installed');
  const cwd = tmpdir(); // of no project
  return asking(path, ['app-server'], { cwd, jsonrpc: false, env: { ...given.env, PATH: pathWith(path, given.env) } }, signal, async (agent) => {
    await greet(agent, given);
    const { config } = await agent.call('config/read', { cwd }) as { config: Json };
    const all: { model: string; displayName?: string; isDefault?: boolean }[] = [];
    let cursor: unknown;
    do {
      const page = await agent.call('model/list', { cursor });
      all.push(...page.data as typeof all);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    // The user's own choice comes before Codex's.
    return all.map((m) => model(m.model, m.displayName, typeof config.model === 'string' ? m.model === config.model : m.isDefault));
  });
}

async function open(context: RunContext, given: RunnerOptions): Promise<OpenSession> {
  const { options, tools, emit, messages } = context;
  const path = given.path ?? await find('codex', given.env);
  if (!path) throw new Error('Codex is not installed');

  // A name of its own for each run: no server of the user can pass for it, and so skip the gate.
  const server = `yoke_${randomBytes(4).toString('hex')}`;
  const servers = new AppServers(options.mcpServers);
  for (const value of servers.secrets) context.secret(value);
  const calls = new Calls(context, server, servers);
  let reached = false;
  const hook = await serveLoopback(async (body) => {
    if ((body as Json | undefined)?.probe === true) { reached = true; return { body: { allow: true } }; }
    if ((body as Json).session_id === thread && (body as Json).agent_id === undefined) messages.answered();
    return { body: await calls.hook(body as Json) };
  });
  context.secret(hook.token);
  context.cleanup(hook.close);

  const command = hookCommand(given.node ?? process.execPath);
  const hookEnv = { YOKE_HOOK_URL: hook.url, YOKE_HOOK_TOKEN: hook.token };
  await probe(command, { ...given.env, ...hookEnv });
  if (!reached) throw new Error('Codex\'s calls could not be checked: this app\'s program does not run scripts. Pass the path of a Node program as `node`.');

  let turn: string | undefined;
  let thread = '';
  let end!: (turn: Json) => void;
  const ended = new Promise<Json>((resolve) => { end = resolve; });
  const usage = new UsageCount();
  let begun = false; // the model has said or done something in this turn
  // Codex tries some ten times more when its sign-in is refused, for 15 s. Once more is enough: it may have renewed it.
  let refusals = 0;
  let refuse!: (said: string) => void;
  const refused = new Promise<string>((resolve) => { refuse = resolve; });
  const agent = startRpc(path, ['app-server'], {
    cwd: options.cwd, jsonrpc: false, servers: servers.all.size > 0,
    env: { ...given.env, PATH: pathWith(path, given.env), ...hookEnv },
  }, {
    onLog: (text) => { if (!calls.repeated(text)) emit({ type: 'log', text }); },
    onExit: context.exited,
    onRequest: (method, params) => calls.request(method, params),
    onNotify(method, p) {
      const main = p.threadId === thread;
      if (main && (method.startsWith('item/') || (method === 'error' && !signedOut(p.error as Json)))) refusals = 0; // it got further
      // What the model said or did, and not a command that went on in the background.
      if (main && method.startsWith('item/') && p.item) {
        const { type, clientId } = p.item as Item;
        if (type === 'userMessage') { if (method === 'item/completed') messages.saved(clientId); }
        else if (method === 'item/started' || type === 'agentMessage' || type === 'reasoning') { begun = true; messages.answered(); }
      }
      if (p.item) calls.goesOn(String(p.threadId), p.item as Item);
      if (method === 'item/completed') calls.completed(p.item as Item, main);
      else if (method === 'item/started') calls.started(p.item as Item);
      else if (method === 'thread/tokenUsage/updated') {
        usage.add(String(p.threadId), p.tokenUsage as { total: Json; last: Json }, turn !== undefined, begun || !main);
        context.counted();
      }
      else if (method === 'turn/started' && main) turn = (p.turn as Json).id as string;
      else if (method === 'turn/completed' && main) { messages.close(); end(p.turn as Json); }
      else if (method === 'error' && main && signedOut(p.error as Json)) {
        const { message, additionalDetails } = p.error as { message?: string; additionalDetails?: string | null };
        if (++refusals > 2 || p.willRetry !== true) refuse(additionalDetails ?? message ?? '');
        else emit({ type: 'log', text: `${method}: ${JSON.stringify(p)}` });
      }
      else if (method === 'warning' || method === 'configWarning' || method === 'error') emit({ type: 'log', text: `${method}: ${JSON.stringify(p)}` });
    },
  });
  context.cleanup(agent.close);

  const { userAgent } = await greet(agent, given);
  const version = /\/(\d+\.\d+\.\d+)/.exec(String(userAgent))?.[1];
  context.about({ version });
  // Only whether there is one is looked at. A provider of the user's own may need none of Codex's.
  const { account, requiresOpenaiAuth: needed } = await agent.call('account/read', { refreshToken: false }).catch((): Json => ({}));
  const signIn = (said?: string) => new SignInNeeded('Codex', needed === false ? 'check the key of the model provider in its configuration' : 'run `codex login`', said, given.env);
  if (account === null && needed === true) throw signIn();

  const ours = (h: Json) => h.source === 'sessionFlags' && h.command === command;
  const write = await Promise.all((options.sandbox?.write ?? []).map((path) => opening(options.cwd, path)));
  const project = await real(options.cwd); // its sandbox does not start with a link in the path
  const nothing = options.userSetup ? undefined : await emptyFolder();
  if (nothing) context.cleanup(() => rm(nothing, { recursive: true, force: true }));
  // Where the app says commands can write, a temporary folder can be too, however closed the others are.
  const scratch = given.env && 'TMPDIR' in given.env ? given.env.TMPDIR : process.env.TMPDIR;
  const ownTemp = !!scratch && await real(resolve(options.cwd, scratch)).then((path) => [project, ...write].some((root) => within(root, path)));
  // Named anew for each run: one of the user's by the same name would be merged into it.
  const permissions = `yoke_${randomBytes(4).toString('hex')}`;
  const config = await sessionConfig(agent, context, server, servers, command, { [permissions]: sandbox(options, ownTemp, nothing) });
  // Where it can write. Said to a session that goes on too: it keeps the folders it had before, whatever its config says.
  const runtimeWorkspaceRoots = [project, ...write];
  const common = {
    cwd: project, model: options.model, permissions, runtimeWorkspaceRoots, approvalPolicy: 'on-request', approvalsReviewer: 'user',
    developerInstructions: options.systemPrompt ?? '',
  };
  // The user's hooks are turned off before any thread starts, since some run at that moment. One could also change a call
  // after it was allowed.
  const off = (hooks: Json[]) => Object.fromEntries(hooks.filter((h) => !ours(h)).map((h) => [h.key as string, { enabled: false }]));
  const theirs = off(await hooksOf(agent, { cwds: [project] }));
  // Codex runs only hooks it trusts, by their hash, which it works out itself: a first thread, never used, shows it.
  const first = await agent.call('thread/start', { ...common, ephemeral: true, config: { ...config, hooks: { ...config.hooks, state: theirs } } });
  const listed = await hooksOf(agent, { threadId: (first.thread as Json).id });
  const own = Object.fromEntries(listed.filter(ours).map((h) => [h.key as string, { trusted_hash: h.currentHash }]));
  // Not in the first thread: they would start twice. `required`: it opens no session without them.
  const chosen = Object.fromEntries([...servers.all].map(([own, { server: { command, args = [], env = {} } }]) => [own, {
    command, args, env, cwd: project, required: true, startup_timeout_sec: START_SECONDS, tool_timeout_sec: CALL_SECONDS,
    default_tools_approval_mode: 'prompt', // yoke then says yes to what the hook let through, and to nothing else
  }]));
  const trusted = { ...config, mcp_servers: { ...config.mcp_servers, ...chosen }, hooks: { ...config.hooks, state: { ...theirs, ...off(listed), ...own } } };
  const opened = await (options.session === undefined
    ? agent.call('thread/start', { ...common, config: trusted })
    : agent.call('thread/resume', { ...common, config: trusted, threadId: options.session, excludeTurns: true })
  ).catch((error: unknown) => { throw new Error(servers.plain(message(error))); });
  thread = (opened.thread as Json).id as string;
  context.about({ model: opened.model });
  const active = (opened.activePermissionProfile as Json | null | undefined)?.id;
  if (active !== permissions) throw new Error('Codex did not take the sandbox that yoke set for this run. The settings of an organization can require another; else, this version of Codex may be too old or too new');
  const more = wider(opened, options, runtimeWorkspaceRoots, ownTemp);
  if (more.length) throw new Error(`Codex's sandbox is more open than the app asked: ${more.join(', ')}`);
  // An organization can have Codex itself answer who may leave the sandbox: yoke would then not hear of it.
  const reviewed = opened.approvalsReviewer === 'user';
  if (!reviewed) {
    const said = 'The settings of an organization have Codex answer by itself whether a command may leave its sandbox';
    if (options.readOnly) throw new Error(`${said}: this run could not be held to reading`);
    emit({ type: 'log', text: `${said}: the gate is not asked about that` });
  }
  for (const source of (opened.instructionSources as string[] | undefined) ?? []) {
    if (!options.userSetup) emit({ type: 'log', text: `Codex also loads the user's own instructions, which cannot be turned off: ${source}` });
  }

  const hooks = await hooksOf(agent, { threadId: thread });
  const asked = reviewed && hooks.some((h) => ours(h) && h.enabled === true && h.trustStatus === 'trusted')
    && hooks.every((h) => ours(h) || h.enabled !== true)
    && reliable('codex', version ?? '0');

  return {
    id: thread,
    gate: asked ? 'every-call' : 'partial',
    async start() {
      if (tools) await toolsListed(tools, 'Codex', agent.ended, emit);
      const started = await agent.call('turn/start', { threadId: thread, input: [{ type: 'text', text: options.prompt, text_elements: [] }] });
      const expectedTurnId = turn ??= (started.turn as Json).id as string;
      // One after the other, for their order. Codex refuses one that comes as the turn ends: it is then left unseen.
      let last: Promise<unknown> = Promise.resolve();
      messages.deliver(({ id, text }) => {
        last = last.then(() => agent.call('turn/steer', { threadId: thread, expectedTurnId, clientUserMessageId: id, input: [{ type: 'text', text, text_elements: [] }] }))
          .catch((error: unknown) => { emit({ type: 'log', text: `Codex did not take a message: ${message(error)}` }); });
      });
      const done = await Promise.race([ended, refused.then((said) => { throw signIn(said); }), agent.ended.then((error) => { throw error; })]);
      const status = done.status === 'completed' ? 'success' : done.status === 'interrupted' ? 'stopped' : 'error';
      if (status !== 'error') return { status };
      const { message: said, codexErrorInfo } = (done.error ?? {}) as { message?: string; codexErrorInfo?: unknown };
      if (signedOut(done.error as Json | null)) throw signIn(said);
      const limit = typeof codexErrorInfo === 'string' && /(Limit|Budget)Exceeded$/.test(codexErrorInfo);
      return { status: limit ? 'limit' : 'error', error: said ?? 'Codex failed without saying why' };
    },
    used: () => usage.total,
    async stop() {
      if (turn !== undefined) await agent.call('turn/interrupt', { threadId: thread, turnId: turn });
    },
  };
}

/**
 * The session's configuration, over the user's own, and never written to their files. Some of it is for the gate: the
 * hook, and the folder not trusted, which also keeps Codex from adding the folder to the user's configuration, and from
 * loading the project's own.
 */
async function sessionConfig(agent: RpcProcess, { options, tools, emit }: RunContext, server: string, chosen: AppServers, command: string, permissions: Json) {
  const { config } = await agent.call('config/read', { cwd: options.cwd }) as { config: Json };
  const servers = Object.keys((config.mcp_servers ?? {}) as Json);
  // It would be merged into the app's.
  const same = servers.find((name) => chosen.all.has(name));
  if (same) throw new Error(`The user's Codex already has an MCP server named ${same}`);
  const roles = Object.entries((config.agents ?? {}) as Json).filter(([, role]) => role !== null && typeof role === 'object').map(([name]) => name);
  if (roles.length && !options.userSetup) emit({ type: 'log', text: `Codex also gives its subagents the user's own roles, which cannot be turned off: ${roles.join(', ')}` });
  return {
    projects: Object.fromEntries([options.cwd, await real(options.cwd)].map((path) => [path, { trust_level: 'untrusted' }])),
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command, timeout: HOOK_SECONDS, onFailure: 'block' }] }] },
    // The commands Codex runs do not see how to reach yoke.
    shell_environment_policy: { exclude: ['YOKE_*'] },
    permissions,
    notify: [],
    mcp_servers: {
      ...(options.userSetup ? {} : Object.fromEntries(servers.map((name) => [name, { enabled: false }]))),
      // Its calls are asked about by the server itself.
      ...(tools ? { [server]: { url: tools.url, http_headers: { Authorization: `Bearer ${tools.token}` }, default_tools_approval_mode: 'approve', tool_timeout_sec: HOOK_SECONDS } } : {}),
    },
    // The last two let the model be given more than the sandbox has, for the calls that follow: it then leaves it unasked.
    // Codex saves the images it makes itself, outside the sandbox.
    features: { ...(options.readOnly && { image_generation: false }), ...(!options.userSetup && { plugins: false, apps: false, memories: false }), request_permissions_tool: false, exec_permission_approvals: false },
    ...(options.userSetup ? {} : { skills: { include_instructions: false } }),
  };
}

/**
 * The sandbox of a run, as a permission profile of Codex. A command that the user's rules allow (`~/.codex/rules`) would run
 * outside it, and Codex would not say so. It does not when the profile keeps something from being read: `nothing`, an empty
 * folder. It has to be there, or on Linux an approved command does not start. Such a command then still has the network only
 * when the profile does.
 */
function sandbox({ sandbox: open = {}, readOnly }: RunOptions, ownTemp: boolean, nothing?: string): Json {
  return {
    extends: readOnly ? ':read-only' : ':workspace',
    filesystem: {
      ...(open.temp === false && { ...(!ownTemp && { ':tmpdir': 'read' }), ':slash_tmp': 'read' }),
      ...(nothing && { [nothing]: 'deny' }),
    },
    network: { enabled: open.network === true },
  };
}

/** An empty folder of its own. Codex reads some characters of a path in a profile as a pattern, so it is in a plain one. */
async function emptyFolder(): Promise<string> {
  const temp = await realpath(tmpdir()).catch(() => '/tmp');
  return mkdtemp(join(/[*?[\]{}]/.test(temp) ? await realpath('/tmp') : temp, 'yoke-nothing-'));
}

/** Whether the path is the folder or in it; both without links. */
const within = (folder: string, path: string): boolean => { const way = relative(folder, path); return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way); };

/** The path without links, also when its end is not there yet. */
const real = (path: string): Promise<string> => realpath(path).catch(async (error) => {
  if (error?.code !== 'ENOENT' || dirname(path) === path) throw error;
  return join(await real(dirname(path)), basename(path));
});

/**
 * A folder to open in Codex's sandbox, which does not start with a link in its path. One in the project must be where it says:
 * a project can come with a `.git` that is a link to the user's home folder.
 */
async function opening(cwd: string, path: string): Promise<string> {
  const [there, root] = await Promise.all([real(path), real(cwd)]);
  // The nearest folder above it that is the project, by any name: from there on, no links.
  for (let base = path; ; base = dirname(base)) {
    if (await real(base) === root) {
      if (there !== join(root, relative(base, path))) throw new Error(`sandbox.write: ${path} is a link, or in one, to ${there}`);
      break;
    }
    if (dirname(base) === base) break;
  }
  return there;
}

/** What Codex says it left open beyond what was asked, if anything. */
function wider(opened: Json, { sandbox: asked = {}, readOnly }: RunOptions, roots: string[], ownTemp: boolean): string[] {
  const { type, networkAccess, writableRoots = [], excludeSlashTmp, excludeTmpdirEnvVar } = (opened.sandbox ?? {}) as { type?: string; networkAccess?: unknown; writableRoots?: string[]; excludeSlashTmp?: boolean; excludeTmpdirEnvVar?: boolean };
  const more = [...writableRoots, ...((opened.runtimeWorkspaceRoots ?? []) as string[])].filter((root) => !roots.includes(root));
  return [
    ...(type === 'readOnly' ? [] : type !== 'workspaceWrite' ? ['everything'] : readOnly ? ['writing in the project'] : []),
    ...(networkAccess === true && !asked.network ? ['the network'] : []),
    ...(asked.temp === false && !(excludeSlashTmp && (excludeTmpdirEnvVar || ownTemp)) ? ['the temporary folders'] : []),
    ...new Set(more),
  ];
}

/** Runs the hook once, as Codex will. */
function probe(command: string, env: AgentEnv): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], { env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
    child.stdin.on('error', () => {});
    child.stdin.end('{"probe":true}');
  });
}

async function hooksOf(agent: RpcProcess, of: { threadId: unknown } | { cwds: string[] }): Promise<Json[]> {
  const { data } = await agent.call('hooks/list', of) as { data: { hooks: Json[] }[] };
  return data.flatMap((entry) => entry.hooks);
}

/** Whether an error of Codex is that its sign-in was refused, or could not be renewed. */
function signedOut(error: Json | null | undefined): boolean {
  const info = error?.codexErrorInfo as string | Record<string, { httpStatusCode?: number | null } | null> | null | undefined;
  if (typeof info === 'string') return info === 'unauthorized';
  return Object.values(info ?? {}).some((of) => of?.httpStatusCode === 401);
}

/** Codex's calls: the gate, asked by the hook and then for what the hook does not show, and what the app is told. */
class Calls {
  /** what the hook let through, by the id a request about it carries */
  readonly #allowed = new Map<string, { tool: string; input: Json }>();
  readonly #told = new Set<string>();
  /** those allowed that Codex has shown no item of, with their conversation: some of its own tools, such as its plan, never have one */
  readonly #quiet = new Map<string, string>();
  /** why the gate refused, for each refusal Codex has not logged yet; and the lines still to come of the one it is logging */
  readonly #refusals: string[][] = [];
  #logging: string[] = [];
  private readonly context: RunContext;
  private readonly server: string;
  private readonly servers: AppServers;

  constructor(context: RunContext, server: string, servers: AppServers) { this.context = context; this.server = server; this.servers = servers; }

  async hook(body: Json): Promise<{ allow: boolean; reason?: string }> {
    const { tool_name: tool, tool_input: given, tool_use_id: id, cwd, tool_target_is_remote: remote } = (body ?? {}) as { tool_target_is_remote?: boolean; tool_name?: string; tool_input?: Json; tool_use_id?: string; cwd?: string };
    if (typeof tool !== 'string' || typeof id !== 'string') return { allow: false, reason: 'This call could not be checked, so it was refused.' };
    if (tool.startsWith(`mcp__${this.server}__`)) return { allow: true }; // the app's own: its server asks
    // Where a command runs is part of what is approved.
    const input = { ...given, ...(tool === 'Bash' || tool === 'apply_patch' ? { cwd } : {}) };
    const shown = this.servers.shown(tool, input);
    this.#tell(id, shown.tool, shown.input);
    const never = remote === true ? 'Nothing can be run on another machine here.' : this.context.options.readOnly && (tool === 'apply_patch' || /image_?gen/i.test(tool)) ? READ_ONLY : undefined;
    const verdict: Verdict = never ? { allow: false, kind: 'denied', reason: never } : await this.context.ask({ id, ...shown });
    if (verdict.allow) {
      this.#allowed.set(id, { tool, input });
      if (tool !== 'Bash' && tool !== 'apply_patch' && !tool.startsWith('mcp__')) this.#quiet.set(id, String(body.agent_id ?? body.session_id));
      return { allow: true };
    }
    this.#told.delete(id);
    this.#refusals.push(verdict.reason.split('\n'));
    this.context.emit({ type: 'tool_result', id, text: verdict.reason, isError: true });
    return { allow: false, reason: verdict.reason };
  }

  /**
   * Whether a line of Codex's log only repeats a refusal of the gate. Codex logs each as an error, also a pause, and the
   * app has been told already. It leaves out the last full stop.
   */
  repeated(line: string): boolean {
    const plain = (text: string | undefined) => text?.trim().replace(/\.$/, '');
    const text = stripVTControlCharacters(line);
    if (this.#logging.length) {
      if (plain(this.#logging.shift()) === plain(text)) return true;
      this.#logging = [];
    }
    const reason = / blocked by PreToolUse hook: (.*)$/.exec(text)?.[1];
    const at = reason === undefined ? -1 : this.#refusals.findIndex(([first]) => plain(first) === plain(reason));
    if (at < 0) return false;
    this.#logging = this.#refusals.splice(at, 1)[0]!.slice(1);
    return true;
  }

  /** What Codex asks its client. Anything unknown is refused with an error. */
  async request(method: string, p: Json): Promise<unknown> {
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval': return { decision: await this.#leaveSandbox(p) };
      case 'item/permissions/requestApproval': {
        if (this.context.options.readOnly) return { permissions: {}, scope: 'turn' };
        const { allow } = await this.context.ask({ id: String(p.itemId), tool: 'request_permissions', input: { permissions: p.permissions, cwd: p.cwd } });
        return { permissions: allow ? p.permissions : {}, scope: 'turn' };
      }
      case 'mcpServer/elicitation/request': return this.#sameMcpCall(p) ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null };
      default: throw new Error(`yoke does not answer ${method}`);
    }
  }

  /**
   * Under 'on-request' Codex asks this only to run something outside its sandbox, and does not always say so: so each
   * one is a question of its own, whatever the hook was told.
   */
  async #leaveSandbox(p: Json): Promise<'accept' | 'decline' | 'cancel'> {
    const id = String(p.itemId);
    const { emit, options } = this.context;
    if (p.environmentId != null && p.environmentId !== 'local') {
      emit({ type: 'log', text: `refused: Codex asked to run something in another environment, ${String(p.environmentId)}` });
      return 'decline';
    }
    if (p.reason) emit({ type: 'log', text: `Codex asks to leave its sandbox: ${String(p.reason)}` });
    if (options.readOnly) {
      emit({ type: 'log', text: 'refused: this run is read-only' });
      return 'decline';
    }
    const call = this.#allowed.get(id);
    // One item can raise several requests, each for a part of the command: what is shown is what this one would run. It
    // comes wrapped in a shell; when it is the call itself, it is shown as the hook showed it.
    const actions = (p.commandActions ?? []) as { command?: string }[];
    const whole = p.command === undefined || (p.approvalId == null && actions.length === 1 && actions[0]?.command === call?.input.command && p.cwd === call?.input.cwd);
    const known = call && whole
      // runs: with the shell Codex wraps it in, which is part of what is approved.
      ? { tool: call.tool, input: { ...call.input, ...(p.command === undefined ? {} : { runs: p.command }) } }
      : p.command === undefined ? { tool: 'apply_patch', input: {} } : { tool: 'Bash', input: { command: p.command, cwd: p.cwd ?? null } };
    // The reason is not in the input: the model words it anew each time, and an approval would not match again.
    const input = {
      ...known.input, outsideSandbox: true,
      ...(p.additionalPermissions ? { permissions: p.additionalPermissions } : {}),
      ...(p.networkApprovalContext ? { network: p.networkApprovalContext } : {}),
      ...(p.grantRoot ? { grantRoot: p.grantRoot } : {}),
    };
    const verdict = await this.context.ask({ id, tool: known.tool, input });
    if (verdict.allow && !options.sandbox?.network && !options.userSetup) emit({ type: 'log', text: 'This call may now write anywhere, but it still has no network: only sandbox.network opens that' });
    return verdict.allow ? 'accept' : verdict.kind === 'denied' ? 'decline' : 'cancel';
  }

  /**
   * Codex asks once more about some MCP calls, after the hook. Only a call the hook let through is accepted, and once.
   * A form, or a page to visit, needs a person's own answer, which a gate cannot give.
   */
  #sameMcpCall(p: Json): boolean {
    const meta = (p._meta ?? {}) as Json;
    const plain = (name: string) => name.replace(/[^A-Za-z0-9_]/g, '_');
    const asks = Object.keys(((p.requestedSchema ?? {}) as { properties?: Json }).properties ?? {}).length > 0;
    if (p.mode === 'form' && !asks && meta.codex_approval_kind === 'mcp_tool_call') {
      const tool = plain(`mcp__${String(p.serverName)}__${String(meta.tool_name)}`);
      for (const [id, call] of this.#allowed) {
        if (plain(call.tool) === tool && canonical(call.input) === canonical(meta.tool_params ?? {})) return this.#allowed.delete(id);
      }
    }
    this.context.emit({ type: 'log', text: `declined: the MCP server ${String(p.serverName)} asked for an answer: ${String(p.message ?? p.title ?? '')}` });
    return false;
  }

  /** The model of a conversation goes on: its calls that Codex says nothing of have ended. */
  goesOn(thread: string, item: Item): void {
    this.#quiet.delete(item.id);
    if (item.type !== 'agentMessage' && item.type !== 'reasoning') return;
    for (const [id, of] of this.#quiet) {
      if (of !== thread) continue;
      this.#quiet.delete(id);
      this.#allowed.delete(id);
      if (this.#told.delete(id)) this.context.emit({ type: 'tool_result', id, text: '', isError: false });
    }
  }

  started(item: Item): void {
    if (item.type !== 'mcpToolCall') return;
    const { tool, input } = this.servers.shown(`mcp__${String(item.server)}__${String(item.tool)}`, (item.arguments ?? {}) as Json);
    this.#tell(item.id, item.server === this.server ? String(item.tool) : tool, input);
  }

  /** main: of the conversation itself, not of a subagent, whose words are not the answer. */
  completed(item: Item, main: boolean): void {
    const { emit } = this.context;
    this.#allowed.delete(item.id); // what was allowed has run
    if (item.type === 'agentMessage' && main && item.text) return emit({ type: 'text', text: String(item.text) });
    if (item.type === 'reasoning' && main) {
      const text = ((item.summary ?? []) as string[]).join('\n\n');
      return text ? emit({ type: 'reasoning', text }) : undefined;
    }
    if (this.#told.delete(item.id)) emit({ type: 'tool_result', id: item.id, ...result(item) });
  }

  #tell(id: string, name: string, input: Json): void {
    if (this.#told.has(id)) return;
    this.#told.add(id);
    this.context.emit({ type: 'tool_call', id, name, input });
  }
}

function result(item: Item): { text: string; isError: boolean } {
  const isError = item.status === 'failed' || item.status === 'declined';
  switch (item.type) {
    case 'commandExecution': return { text: String(item.aggregatedOutput ?? ''), isError };
    case 'fileChange': return { text: ((item.changes ?? []) as { path: string }[]).map((c) => c.path).join('\n'), isError };
    case 'mcpToolCall': {
      const { content, isError: failed } = (item.result ?? {}) as { content?: { type?: string; text?: string }[]; isError?: boolean };
      const text = item.error ? String((item.error as Json).message) : (content ?? []).map((c) => c.text ?? `[${c.type}]`).join('\n');
      return { text, isError: isError || failed === true };
    }
    default: return { text: JSON.stringify(item.results ?? item.agentsStates ?? ''), isError };
  }
}

/**
 * Codex gives each conversation's tokens so far, and may give the same figures twice. A run is what was added to them
 * since its turn began, subagents included.
 */
class UsageCount {
  total: Usage | undefined;
  readonly #seen = new Map<string, Json>();

  /**
   * counts: false for what was used before the turn, in a session that goes on. begun: false while the model has said nothing:
   * the first figures of a conversation are then those of an earlier run, which Codex says again as it tells of a limit.
   */
  add(thread: string, { total, last }: { total: Json; last: Json }, counts: boolean, begun: boolean): void {
    const before = this.#seen.get(thread);
    this.#seen.set(thread, total);
    if (!counts || !before && !begun) return;
    const added = (key: string) => {
      if (!before) return last[key];
      return typeof total[key] === 'number' ? Math.max(0, total[key] - (sum(before[key]) ?? 0)) : undefined;
    };
    const t = this.total ?? {};
    this.total = {
      inputTokens: sum(t.inputTokens, added('inputTokens')), outputTokens: sum(t.outputTokens, added('outputTokens')),
      cacheReadTokens: sum(t.cacheReadTokens, added('cachedInputTokens')), cacheWriteTokens: sum(t.cacheWriteTokens, added('cacheWriteInputTokens')),
    };
  }
}
