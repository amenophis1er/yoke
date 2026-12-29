/**
 * What an app sees, whichever agent runs. An agent's own details stay in its adapter.
 */

/**
 * How much of what an agent does is asked about first.
 * every-call: nothing runs without asking the gate. partial: some calls are not asked about. none: no call is.
 */
export type GateLevel = 'every-call' | 'partial' | 'none';

export interface Capabilities {
  /** the most this runner can reach; what a run really gets is checked again before its prompt is sent */
  gate: GateLevel;
  /** a session can be continued from another process */
  resume: boolean;
  /** the app's own tools can be offered */
  hostTools: boolean;
  /** cost: the agent's own estimate of it, and the tokens */
  usage: 'tokens' | 'cost' | 'none';
  /** the app can say something to the agent while it works: send() of a run */
  send: boolean;
  /** a run can be held to reading: `readOnly` of its options */
  readOnly: boolean;
  /** the app can choose MCP servers for a run: `mcpServers` of its options */
  mcpServers: boolean;
}

export interface Runner {
  readonly id: string;
  readonly can: Capabilities;
  /**
   * Checks the options, and throws a YokeError if this runner cannot do what they ask. Nothing starts until the result
   * is read. Leaving the loop early stops the agent.
   */
  run(options: RunOptions): Run;
  /**
   * The models the agent offers on this machine, in its own order: those of the user's sign-in, or of every provider it can
   * use. The agent is asked, without a prompt. Rejects when it is not installed, or does not answer.
   * Without a sign-in the list may be empty, as Muse's is.
   */
  models(): Promise<AgentModel[]>;
}

/** A run, read as a loop. */
export interface Run extends AsyncGenerator<RunEvent, void, void> {
  /**
   * Say something to the agent while it works. It gets it at its next step, so once the calls it has open have ended, those
   * of the app's own tools included; sent before the run is read, after the prompt. Several arrive in the order they were
   * sent. If the agent has just finished, it goes on with it in the same run.
   *
   * Gives the message's id, or `undefined` when it is not taken, because the run is over, ending or paused: put it in the
   * prompt of the next one. For each one taken, a `message_seen` event says that the model has it, or else `unseen` of the
   * done event names it. Throws a YokeError, `no_send`, for an agent that cannot do this (`can.send`).
   */
  send(text: string): string | undefined;
}

export interface UnseenMessage {
  id: string;
  /**
   * true: it is in the session, where the model finds it when that goes on: do not send it again. false: the agent did not
   * keep it. When the agent's program ended in the middle, it may not have had the time to say that it did.
   */
  inSession: boolean;
}

export interface AgentModel {
  /** for `model` in the options of run() */
  id: string;
  /** for people. OpenCode gives none: it is the id again. */
  name: string;
  /** The one a run without `model` uses. On none when the agent does not say: OpenCode and Antigravity never do. With
   * `userSetup`, Claude Code uses the model of the user's settings instead, when they chose one. */
  isDefault?: true;
}

export interface RunOptions {
  prompt: string;
  /** the folder the agent works in: a full path */
  cwd: string;
  model?: string;
  systemPrompt?: string;
  /** the app's own tools */
  tools?: AppTool[];
  /**
   * MCP servers for this run, by a name of the app's (letters and digits, with `-` between, up to 32). Each
   * is started for the run, and stopped with it; when one does not start, the run ends with an error and the model is asked nothing. The
   * gate is asked about each call, as `mcp__<name>__<tool>` with its full input. That is all that stands before it: a
   * server has the user's rights, and is in no sandbox, Codex's included. The user's own stay off, but in Muse and Antigravity, which start them too. Not with
   * `userSetup`, where one of theirs could have the same name, nor with `readOnly`.
   */
  mcpServers?: Record<string, McpServer>;
  /** asked before every call. 'ungated' lets the agent do anything: it has to be written out, never left out. */
  gate: Gate | 'ungated';
  /** accept a runner that does not ask about every call. Left out, such a runner is refused. */
  acceptGate?: 'partial' | 'none';
  /** the session to continue; left out, a new one */
  session?: string;
  signal?: AbortSignal;
  /**
   * The most tool calls the agent may make in this run, refused ones and those of its subagents included. The next one is
   * refused, and the run ends with `limit`, also what is still running then; its session can go on in another run. Left out, there is no limit: an agent
   * that goes in circles then does so until its `signal` is aborted.
   */
  maxToolCalls?: number;
  /**
   * Load what the user has set up for themselves in the agent: MCP servers, plugins, skills. Off when left out, so that
   * an app behaves the same on every machine; but Muse starts their MCP servers whenever the app gives it tools, and Antigravity always starts what they have set up. With it, what they have set up runs as they set it up, without the gate:
   * their MCP servers are started, for one. The gate is still asked about each call the agent makes.
   */
  userSetup?: boolean;
  /**
   * Codex: what its sandbox leaves open to the commands it runs, for this run. The gate is still asked about each. Left out,
   * they write in `cwd` and the temporary folders only, not in the `.git` there, and have no network: a command that needs
   * more is asked about a second time, with `outsideSandbox: true`. Allowed, it can write anywhere, but
   * has the network only with `network` here, and no sandbox of its own. What the user's own Codex rules allow stays in the sandbox too, unless `userSetup`
   * is on: they are then followed, without that second question, and a command allowed outside has no sandbox at all. A run whose sandbox is not as asked ends with an error.
   * Claude Code and OpenCode have no sandbox to open; for Muse and Antigravity it changes nothing, and a `log` says so.
   */
  sandbox?: SandboxOpenings;
  /**
   * Codex: the agent can read and run commands, but change no file, in `cwd` or elsewhere. Its sandbox holds the commands to
   * that, and they have no network. A request to leave the sandbox, an edit of a file and the making of an image are refused without asking
   * the gate. It is still asked about the rest: each command, before Codex asks for more, and a web search, which does not go through the sandbox. Also when the session has written before. A run that Codex does not hold to
   * reading ends with an error before the prompt is sent. The app's own `tools` run in the app: this says nothing of them. Not with `sandbox` or `userSetup`. For an
   * agent that cannot promise it (`can.readOnly`), it is refused.
   */
  readOnly?: boolean;
  /**
   * Gets a record when the run starts and another when it ends, however it ends. Sent nowhere: where they go is up to the
   * app. Not waited for, and what it throws or rejects with is ignored.
   */
  onTrace?: RunTraceSink;
  /**
   * The app's own id, put on both records, to follow a task through several runs, or through byok too. 1 to 64 letters,
   * digits, `_`, `.`, `:` or `-`, and not shaped like a key, else left out. Never given to the agent.
   */
  traceId?: string;
}

/** An agent found on this machine. */
export interface Detected {
  id: AgentId;
  path: string;
  version: string;
  /** the version of it that this yoke was tested with */
  testedVersion: string;
  /**
   * How the installed one compares. `older`: the user should update it; its gate is only `partial`, so runs are refused
   * unless the app accepts that (but for an early build of the tested version, such as an alpha). `newer`: it is accepted, but was not tested. yoke updates nothing and looks nothing up online.
   */
  versionIs: 'older' | 'tested' | 'newer';
  /**
   * Whether the agent says it has a sign-in; yoke never reads the sign-in itself. Not whether it still works: a run that
   * finds it does not ends with `failure.kind` `sign_in`. OpenCode also runs without one, on its own free models.
   */
  signedIn: boolean;
  can: Capabilities;
}
export type AgentId = 'claude-code' | 'codex' | 'opencode' | 'muse' | 'antigravity';

export interface RunnerOptions {
  /** the agent's program, as detect() gives it; left out, it is looked for */
  path?: string;
  /**
   * Codex, Muse and Antigravity: a Node program, for an app whose own cannot run a script (a single-file binary, or Electron with that turned
   * off).
   */
  node?: string;
  /**
   * The app, as the agent's maker is told: OpenAI asks each app to name itself. Codex and Claude Code pass it on; OpenCode,
   * Muse and Antigravity are told, and what they do with it is not known to be more. Left out, it is `yoke`.
   */
  app?: AppInfo;
  /**
   * What to change in the environment the agent gets, which is otherwise the app's own: a variable to add or replace, or
   * `undefined` to leave one out. It is how to use another account of the same person (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`), and
   * to keep what is only the app's, such as `PORT`, from the commands the agent runs. The agent can read all of it. What
   * yoke itself sets comes last.
   */
  env?: AgentEnv;
}

export type AgentEnv = Record<string, string | undefined>;

export interface SandboxOpenings {
  /** The network, all of it: the internet, listening on a port, and the services of this machine. */
  network?: boolean;
  /**
   * Whether commands can write in the temporary folders, `/tmp` and `$TMPDIR`. They can when left out. Closed, a program that
   * needs one fails, unless `env` of `runner()` gives it a `TMPDIR` inside `cwd` or `write`.
   */
  temp?: boolean;
  /** Folders to write in besides `cwd`, as full paths. Links are followed, but one inside `cwd` ends the run. With a `.git` among them, a command can also change its hooks. */
  write?: string[];
}

export interface AppInfo {
  /** a fixed name, such as my-app: letters, digits, _ and -, up to 64 */
  name: string;
  /** the name people know it by */
  title?: string;
  /** letters, digits, and . _ + -, up to 64 */
  version?: string;
}

/** A program that speaks MCP on its input and output. */
export interface McpServer {
  /** found in the PATH, or a full path */
  command: string;
  args?: string[];
  /** Added to its environment. Of the app's own variables, Codex gives it only a few, such as PATH and HOME; the others may give it all. */
  env?: Record<string, string>;
}

export interface AppTool {
  /** letters, digits, _ and -, up to 64 */
  name: string;
  description: string;
  /** JSON Schema of the input. It is shown to the model; yoke does not check the input against it. */
  inputSchema: Record<string, unknown>;
  run(input: Record<string, unknown>, context: { signal: AbortSignal }): Promise<AppToolResult> | AppToolResult;
}
export type AppToolResult = string | { text: string; isError?: boolean };

/** A call an agent wants to make. It is plain JSON, so a deferred one can be stored. */
export interface ToolCall {
  /** names this question; it is not always the id of the tool_call event */
  id: string;
  session: string;
  /** app: one of the app's own tools. agent: one of the agent's, or of a server the agent loads. */
  source: 'app' | 'agent';
  tool: string;
  input: Record<string, unknown>;
}

/**
 * The app's policy. It is code, and normally answers at once; it answers 'defer' when a person must decide. Calls are
 * put to it one at a time. If it throws, the call is refused.
 */
export type Gate = (call: ToolCall, context: { signal: AbortSignal }) => Promise<GateDecision> | GateDecision;
export type GateDecision =
  | { decision: 'allow' }
  /** reason: told to the agent */
  | { decision: 'deny'; reason?: string }
  /** refuse for now and end the turn; run again with the same session once a person has decided */
  | { decision: 'defer' };

export type RunEvent =
  /** always before anything the agent says or does */
  | { type: 'session'; id: string }
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  /**
   * What the agent wants to do: sent before the gate is asked, so also for a call that is then refused. An app that is
   * busy with an earlier event can read it only after its gate was asked.
   */
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; text: string; isError: boolean }
  /**
   * Every 30 seconds for each call that has no result yet: it is still open, and the agent's program is there. Not that
   * it gets anywhere. Also while the gate is asked about it. `seconds`: since its tool_call.
   */
  | { type: 'tool_open'; id: string; seconds: number }
  /** the model has this message of send(), and has said or done something since */
  | { type: 'message_seen'; id: string }
  /**
   * What this run has used so far, each time the agent says more: totals, not what was added. `done.usage` has
   * the last word. Codex says it after each answer of the model, once the calls in that answer have ended;
   * Claude Code only when it has answered, so mostly once, just before `done`.
   */
  | { type: 'usage'; usage: Usage }
  /** a line from the agent's program or from yoke, for a run that goes wrong */
  | { type: 'log'; text: string }
  /** always last, and once */
  | DoneEvent;

export type RunStatus = 'success' | 'waiting_approval' | 'stopped' | 'limit' | 'error';

export interface DoneEvent {
  type: 'done';
  status: RunStatus;
  /** waiting_approval: the call a person must decide on. Also when the run was stopped just after it was deferred. */
  deferred?: ToolCall;
  /** error, and limit when the agent says which */
  error?: string;
  /** limit: whose. `maxToolCalls` is the app's own; `agent`, one of the agent or of the user's account, such as a rate or a credit. */
  limitedBy?: 'maxToolCalls' | 'agent';
  /** error: why, for the app to act on. `sign_in` is one a person can put right. */
  failure?: { kind: Exclude<RunFailureKind, 'limit' | 'stopped'> };
  /** the messages of send() that were taken and that the model has not answered, in the order they were sent; left out when there is none */
  unseen?: UnseenMessage[];
  /** as the agent reported it, for this run */
  usage?: Usage;
}

export interface Usage {
  /** cache reads included */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

/**
 * A run as records to log, store or chart (`onTrace`), with byok's names where they mean the same. Times are in ms; a field
 * that is absent is unknown, never zero. No prompt, answer, reasoning, tool's name or data, folder, key or agent's sentence
 * is in them. Strings from outside (models, ids, versions) are there only when short and shaped as such, which is a
 * filter and not a proof: a model's name can still say whose it is.
 */
export type RunTrace = RunTraceStart | RunTraceEnd;
export type RunTraceSink = (trace: RunTrace) => void | Promise<void>;

/** One with no end after it is a run still going, or one whose app was gone before it ended. */
export interface RunTraceStart {
  type: 'start';
  /** the version of this format */
  v: 1;
  /** a new random id for each run, the same on both its records */
  id: string;
  /** the app's own */
  traceId?: string;
  agent: string;
  /** epoch ms */
  startedAt: number;
  /** whether the run continues a session */
  resumed: boolean;
  /** the agent's id for the session. On the start of a new one it is not known yet. */
  session?: string;
  requestedModel?: string;
}

export interface RunTraceEnd extends Omit<RunTraceStart, 'type'> {
  type: 'end';
  agentVersion?: string;
  /** the model the agent said it used, for its own turn and not its subagents' */
  model?: string;
  durationMs: number;
  /** until the prompt could be given: the agent started, its session open, its gate checked */
  setupMs?: number;
  /** until the first text, reasoning or tool call */
  firstOutputMs?: number;
  /** success, or waiting for a person as the app asked */
  ok: boolean;
  status: RunStatus;
  /** when stopped: by the app's signal, by the app leaving the loop, or by the agent itself */
  stoppedBy?: 'signal' | 'left' | 'agent';
  /** as on the done event */
  limitedBy?: DoneEvent['limitedBy'];
  toolCallCount: number;
  /** left out when the run is 'ungated' */
  gate?: GateCounts;
  usage?: Usage;
  /** the run did not succeed: what was known by then, not the bill */
  usagePartial?: true;
  /** how the agent's program ended, when that is why the run failed: with `exited`, and `setup` when it had started */
  exitCode?: number;
  exitSignal?: string;
  failure?: { kind: RunFailureKind };
}

/** What the app's gate was asked, and what came of it. */
export interface GateCounts {
  /** the calls put to it. One that was open when the run ended is in none of the counts below. */
  asked: number;
  allowed: number;
  denied: number;
  deferred: number;
  /** it threw or gave no decision, so the call was refused */
  failed: number;
  /** how long the run waited for its answers */
  waitedMs: number;
}

/**
 * sign_in: the agent has no sign-in, or the one it has was refused, such as one that expired: the person signs in with the
 * agent's own command, which `error` names. setup: the agent or its session could not be opened. gate: its gate is weaker than the app accepts. exited: its program
 * ended in the middle. limit: as the status. stopped: as the status. agent: the agent said the turn failed.
 */
export type RunFailureKind = 'sign_in' | 'setup' | 'gate' | 'exited' | 'limit' | 'stopped' | 'agent';

export type YokeErrorCode = 'invalid_options' | 'gate_too_weak' | 'no_resume' | 'no_host_tools' | 'no_send' | 'no_mcp_servers';

/** The run was refused before anything started. */
export class YokeError extends Error {
  readonly code: YokeErrorCode;

  constructor(code: YokeErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'YokeError';
  }
}
