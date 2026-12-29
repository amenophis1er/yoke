# yoke: the guide

The features, with their limits. The [README](../README.md) has the overview.

- **Run an agent:** [the gate](#the-gate), [events](#events), [stop a run](#stop-a-run), [choose a model](#choose-a-model),
  [what the agent loads by itself](#what-the-agent-loads-by-itself)
- **During and after a run:** [say something while it works](#say-something-while-it-works),
  [ask a person, and go on later](#ask-a-person-and-go-on-later)
- **Give it more:** [your own tools](#give-the-agent-your-own-tools), [an MCP server](#give-the-agent-an-mcp-server),
  [the account and the environment](#choose-the-account-and-what-the-agent-can-see)
- **Codex only:** [open its sandbox](#open-codexs-sandbox), [let it read, and change nothing](#let-codex-read-and-change-nothing)
- **Before you ship:** [name your app, and log its runs](#name-your-app-and-log-its-runs), [versions](#versions),
  [what to know before you rely on it](#what-to-know-before-you-rely-on-it), [Linux](#linux)

## The gate

```ts
import { detect, runner, type GateDecision, type ToolCall } from '@amenophis1er/yoke';

const found = await detect(); // [{ id: 'claude-code', path, version, versionIs, signedIn, can, … }, { id: 'codex', … }, …]

// Your policy, in code. It answers at once, or 'defer' when a person must decide.
const policy = (call: ToolCall): GateDecision => {
  if (call.tool === 'Bash' && /\brm\b/.test(String(call.input.command))) return { decision: 'defer' };
  return { decision: 'allow' };
};

const run = runner('claude-code').run({ prompt: 'Fix the failing test.', cwd: '/path/to/project', gate: policy });
for await (const event of run) console.log(event);
```

The gate is asked before every call the agent makes. It answers one of these:

- `allow`: the call goes ahead.
- `deny`: it does not. The `reason` you give is for the agent.
- `defer`: a person must decide. The run ends, and [goes on later](#ask-a-person-and-go-on-later).

It is required: to run an agent without one, write `gate: 'ungated'`. Tools have the agent's own names, so a policy that looks
at them is written per agent. The one above is an example, not protection: a file can be deleted without `rm`.

## Events

| Event | |
| - | - |
| `session` | the session's id: keep it to continue later |
| `text`, `reasoning` | what the agent says and thinks |
| `tool_call`, `tool_result` | what it wants to do, also when that is then refused, and what came of it |
| `tool_open` | every 30 seconds for a call without a result yet: it is still open. A long command says nothing else |
| `message_seen` | the agent has the message you sent while it works |
| `usage` | what the run has used so far, for a budget. all but Claude Code say it as they work, Claude Code when it has answered |
| `log` | a line from the agent's program or from yoke |
| `done` | always last: `success`, `waiting_approval`, `stopped`, `limit` or `error`, with the usage |

With `error`, `failure.kind` says why. When it is `sign_in`, the agent needs the user to sign in, or to do it again, and `error`
names the command: yoke never signs in itself.

## Stop a run

Abort the `signal` you gave it, or leave the loop. With `await using run = …`, leaving the block stops it too.

`maxToolCalls: 50` ends a run that goes in circles, with the status `limit` and `limitedBy: 'maxToolCalls'`. When `limitedBy` is
`'agent'`, it was a limit of the agent or of the user's account.

## Choose a model

`await runner('codex').models()` asks the agent which models it offers, without a prompt: `[{ id, name, isDefault? }, …]`. Give an
`id` as `model` in the options of `run()`. Left out, the agent uses its own default.

The list is what the user's sign-in gives. In OpenCode it is all the providers it can use, with ids such as
`deepseek/deepseek-flash`, and without names or a default. Antigravity does not say its default either.

## What the agent loads by itself

**The user's MCP servers, plugins and skills are not loaded**, unless you pass `userSetup: true`. Three agents always read some of
the user's setup:

- Codex reads the user's own `AGENTS.md` and subagent roles.
- Muse reads the user's own rules and memory, `~/.claude/CLAUDE.md` included. It also starts the user's MCP servers whenever you
  give it tools or MCP servers of your own.
- Antigravity reads the user's own rules and skills, and starts the user's MCP servers, hooks and plugins. yoke cannot turn them off.

**The project's own instructions are not loaded** (`CLAUDE.md`, `AGENTS.md`). Put what the agent must know in `systemPrompt`. Again
three agents read some of them:

- OpenCode reads an `AGENTS.md` in a subfolder it works in.
- Muse reads the memory committed in the project. With tools or MCP servers of yours, it also reads the project's instructions
  and skills.
- Antigravity reads the project's `AGENTS.md`, `GEMINI.md`, rules and skills, in any folder.

## Say something while it works

```ts
const run = runner('codex').run({ prompt: 'Build the page.', cwd: '/path/to/project', gate: policy });
button.onclick = () => run.send('Use the blue logo.'); // gives the message's id
for await (const event of run) console.log(event);
```

The agent gets it at its next step, once the command or tool it has open has ended. If it was just finishing, it goes on in the
same run. For each message, exactly one of these happens:

- **`send()` gives `undefined`**: the run is over, ending or paused. Put the message in the next prompt.
- **A `message_seen` event has its id**: the agent has it, and has answered or acted since.
- **Its id is in `unseen` of the `done` event**: the run ended first. With `inSession: true` the agent finds it when the session
  goes on, so do not send it again. With `false`, do.

All five agents can do this. When a turn fails while a message waits, Claude Code, OpenCode and Antigravity go on with it: the run then ends as that
last turn does, and a `log` event has the failure.

## Ask a person, and go on later

When the gate answers `defer`, the call is refused for now and the run ends with `waiting_approval`. The app can close. Once the
person has said yes, run again with the same session, even from another process:

```ts
import { approvedOnce, runner, type ToolCall } from '@amenophis1er/yoke';

// From the first run: `session` is the id of its session event, `deferred` is done.deferred. Both can be stored as JSON.
function goOn(session: string, deferred: ToolCall) {
  const approved = approvedOnce(deferred);
  return runner('claude-code').run({
    session,
    cwd: '/path/to/project',
    prompt: 'It was approved. Make that same call again, then go on.',
    gate: (call) => (approved(call) ? { decision: 'allow' } : policy(call)),
  });
}
```

`approvedOnce` allows that exact call, once. The agent makes the call again itself, so it can differ: then your policy is asked
as usual.

## Give the agent your own tools

```ts
import { runner, type AppTool } from '@amenophis1er/yoke';

const getPrice: AppTool = {
  name: 'get_price',
  description: 'The price of a product.',
  inputSchema: { type: 'object', properties: { product: { type: 'string' } }, required: ['product'] },
  run: (input) => `The ${String(input.product)} costs $12.40`, // yoke does not check the input against the schema
};

runner('codex').run({ prompt: 'What does the blue mug cost?', cwd: '/path/to/project', tools: [getPrice], gate: policy });
```

They run in your app, and the gate is asked about them too, with `call.source === 'app'`. In Muse they
[need a folder you trust](#muse), and in Antigravity each call has
[3 minutes](#antigravity).

## Give the agent an MCP server

```ts
runner('codex').run({ …, mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest'], env: { … } } } });
```

It is for one run, in all five agents. The agent starts the server, and stops it with the run; for Antigravity yoke does.

**Your gate is all that stands before it.** It is asked about each call, as `mcp__playwright__browser_navigate`, with the whole
input. But the server has the user's rights, and is not in the agent's sandbox.

- **Install it beforehand**, rather than let `npx` download it. When it does not start in a minute (in Muse, 30 seconds), the run
  ends with an error and the model is asked nothing.
- A server that does not end when asked can be left running when your app is killed, or when the agent's own program crashes. When a
  run ends or is stopped, yoke ends it.
- The model gets the server's images. Your `tool_result` event has only a word for them.
- `mcpServers` does not go with `userSetup`, nor with `readOnly`.
- The user's own servers stay off, except in Muse and Antigravity, which start them too. There, one with the same name as yours has
  its calls refused.

## Choose the account, and what the agent can see

An agent gets your app's environment. `env` changes that: a variable to add or replace, or `undefined` to leave one out.

```ts
const work = { CODEX_HOME: '/Users/me/.codex-work', PORT: undefined }; // a second sign-in, and not your server's port

const found = await detect({ env: work });  // is that one signed in?
runner('codex', { env: work }).run({ … });
```

`CODEX_HOME` is Codex's, `CLAUDE_CONFIG_DIR` Claude Code's.

The agent can read all it is given, and so can most of the commands it runs: leave out your app's own keys. That keeps them out of
sight, not out of reach: a command made for it can read the environment of your app itself.

## Open Codex's sandbox

Codex runs commands in a sandbox: they write in `cwd` and the temporary folders, and have no network. So `npm install`, a local
server and `git commit` do not work there. To open what the work needs:

```ts
runner('codex').run({ …, sandbox: { network: true, write: ['/path/to/project/.git'] } });
```

It is for Codex only, and holds for one run: give it again with `session`. When Codex does not take the sandbox as asked, the run
ends with an error before the prompt is sent.

### Without opening it

When the sandbox stops a command, Codex asks to run it outside, and your gate gets a second question, with
`outsideSandbox: true`. If it allows that, the command can write anywhere, but it still has no network: only `network` opens that.
Nor does it get what else the sandbox refuses, such as starting a sandbox of its own (`xcodebuild` does).

### What each opening means

- **`network` is all of it**, this machine's own services too. A command can read most of your files, and the environment of your
  other programs, your app included. With the network it can also send them: your gate is what stands in the way.
- **`write` with a `.git` lets a commit through, and also a change to its hooks**, which run later without a sandbox. In a git
  worktree, give both folders that `git rev-parse --path-format=absolute --git-dir --git-common-dir` prints.
- **Links in `write` are followed, except inside `cwd`.** A project could come with a `.git` that leads to your home folder, so such
  a run ends with an error.
- **`temp: false` closes the temporary folders**, `/tmp` and `$TMPDIR`. A program that needs one then fails, unless you give it a
  `TMPDIR` in the project, or in a folder of `write`, with `env` in the options of `runner()`.
- **`npm install` needs its cache too**, which is in the home folder. Give it one of its own, with
  `env: { npm_config_cache: '/tmp/my-app-npm' }` in the options of `runner()`, or add `~/.npm` to `write` as a full path. Without
  either it fails with `EPERM`.

### Commands the user always allows

Commands that the user has told Codex to always allow (`~/.codex/rules`) stay in the sandbox too, and Codex does not ask to run them
outside: open what they need.

With `userSetup: true` they leave it, as in the user's own Codex, and only the first question tells your gate of them. A command that
your gate allows outside then has no sandbox at all.

## Let Codex read, and change nothing

`readOnly: true` is for a review. The agent reads the project and runs commands such as `git log`, but no file can be changed, in the
project or elsewhere, and its commands have no network. Codex's sandbox holds them to that. yoke refuses edits, and requests to leave
the sandbox, without asking your gate. A session that has written before can go on read-only.

- Your gate still gets the rest: each command, and a web search, which is not held by the sandbox.
- A command that needs a temporary file fails, a shell heredoc (`<<EOF`) and most test suites included.
- Your own `tools` run in your app: they can do what you let them.
- It is for Codex only (`runner(id).can.readOnly`), and not with `sandbox`, `userSetup` or `mcpServers`. The others refuse it: they
  have no sandbox here that could hold them to it.

## Name your app, and log its runs

`runner('codex', { app: { name: 'my-app', title: 'My App', version: '1.2.0' } })` tells the agent's maker which app this is. OpenAI
asks for that.

`onTrace: (record) => logger.info(record)` in the options of `run()` gives one record as a run starts and one when it ends: how long
it took, the agent and its version, tokens, how many calls were made and refused, and why it failed. Nothing the run was about is in
them, and yoke sends them nowhere. `traceId` puts your own id on both.

## Versions

The [README](../README.md#the-agents) says which version of each agent yoke was tested with. `detect()` compares the installed one, as
`versionIs`:

- `tested` or `newer`: accepted.
- `older`: refused, unless you accept a weaker gate with `acceptGate: 'partial'`. An alpha of the tested version also says `older`,
  but is accepted.

yoke never updates an agent, nor itself.

yoke looks for the agent's program itself. To choose which one it runs, give its `path` in the options of `runner()`. An app whose own
program cannot run a script, such as a single-file binary, also gives a Node program there for Codex, Muse and
Antigravity, as `node`.

For Claude Code, yoke runs the installed `claude`, never the copy that comes with the SDK. `npm install --omit=optional` leaves that
copy out, along with any other optional package.

## What to know before you rely on it

- **Allowing a command allows all it does.** Claude Code, OpenCode and Antigravity have no sandbox here: it runs with the user's own
  rights. Codex and Muse have one, which helps but is not a guarantee.
- **A setup by the machine's administrator can weaken the gate.** yoke checks before it sends the prompt, and ends the run with an
  error, unless the app accepts that with `acceptGate: 'partial'`.
- **Windows is not supported yet.** yoke has not been tried there, and could leave an agent's own commands running.

### Codex

- **Text typed into a program that is already running is not asked about.** Refuse interactive programs, such as a bare shell, if that
  matters.
- **Many runs at once can hit OpenAI's rate limit.** Codex then waits about a minute before it tries again, which looks like a hang;
  `log` events say that it is reconnecting.

### Muse

- **With tools or MCP servers of your own, Muse has to trust the folder**: it takes them in no other. yoke turns the project's hooks
  off, but its instructions and skills then reach the model. Give none in a folder you do not trust.
- **In a project with an `.mcp.json`, such a run is refused**, unless you pass `acceptGate: 'partial'`: Muse starts those servers
  without asking. The same goes for any run when the user has trusted that folder in Muse.
- **Muse can save what it is told to the user's own memory**, for later sessions in any project. Refuse its tool `add_memory` if your
  app does not want that.

### Antigravity

- **In a project that has it start something, a run is refused**, unless you pass `acceptGate: 'partial'`: Antigravity would start it
  without asking. That is any hook, MCP server, plugin, agent or workflow in the project's `.agents`, up to the top of the repository, and a
  `.gemini/config.json`.
- **A call to one of your tools or MCP servers has 3 minutes**, then Antigravity goes on without its answer. The time your gate takes
  does not count.
- **It cannot use its browser here.** That is the user's own Chrome, with their sign-ins, so yoke refuses it.
- **A hook of the user's can change a call after your gate allowed it.** yoke sees that, and ends the run before the call is made.
- What your tools and servers offer is also written in `~/.gemini/antigravity-cli/mcp`, by Antigravity, and stays there. No key is in it.

## Linux

Checked on Ubuntu 26.04, but for Antigravity, which was tried on macOS only. Claude Code and OpenCode need nothing more.

**Codex needs `bubblewrap`**: `sudo apt install bubblewrap`. Ubuntu 24.04 needs
[one more step](https://learn.chatgpt.com/docs/sandboxing). Without it, on Ubuntu, Codex's sandbox does not start and its commands
fail.

**In a Docker container** with Docker's usual settings, Codex's sandbox does not start even with `bubblewrap`. Nothing then runs, unless
you pass `userSetup: true` and your gate allows the call that leaves the sandbox (`outsideSandbox: true`).

**On Ubuntu, Muse's commands fail until its sandbox is allowed.** It uses a `bubblewrap` of its own, so installing the package does not
help. An AppArmor profile for Muse does: it is in the [design](https://github.com/amenophis1er/yoke/blob/main/docs/spec.md#linux).
