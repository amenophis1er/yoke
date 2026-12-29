# yoke: design spec

Agreed with Amen on 2026-12-26.

## The problem

Many apps want to hand work to a coding agent the user has already installed and signed in to.
Today each app writes its own integration, mostly for Claude Code alone. Adding Codex means doing it again in every app.

## What yoke is

A Node library. An app imports it, asks which agents are on the machine, picks one and runs it. The app sees the same
events and keeps the same controls whichever agent it is.

It needs a real host where the agents are installed: macOS, Linux or a container. Windows is meant to follow.

**It is not:**
- a model client: that is byok, and the two do not depend on each other;
- a browser library: a page or an extension cannot start a program;
- an installer, or a sign-in: the user installs each agent and signs in with that agent's own command;
- an orchestrator: queues, budgets across runs, retries and fleets stay in the app.

## The interface

Drawn from an earlier app's own engine, which already ran Claude Code and byok behind one contract.

```ts
import { detect, runner } from '@amenophis1er/yoke';

const found = await detect();
// [{ id: 'codex', version: '0.180.0', testedVersion: '0.180.0', versionIs: 'tested', path: '/opt/homebrew/bin/codex', signedIn: true, can: { … } }, …]

const run = runner('codex').run({
  prompt, cwd, model, systemPrompt,
  tools: [getPrice],                       // the app's own tools, as functions
  gate: async (call) => ({ decision: 'allow' }),   // or 'deny' with a reason, or 'defer'
  session: savedId,                        // left out: a new one
  signal,
  userSetup: false,                        // the user's own MCP servers, plugins and skills
});

for await (const event of run) { … }
```

**Events:** `session`, `text`, `reasoning`, `tool_call`, `tool_result`, `tool_open`, `message_seen`, `usage`, `log`, `done`.

**`gate` is required.** An app that wants no gate writes `gate: 'ungated'`: leaving it out is an error.

**`done.status`:** `success`, `waiting_approval`, `stopped`, `limit`, `error`, with the usage the agent reported.

**With `error`, `done.failure.kind` says why,** in a word an app can act on. `sign_in` is the one a person can put right: the
agent has no sign-in, or the one it has was refused, such as one that expired. `error` then names the agent's own command
for it. It is taken from the agent's own error codes, not from its wording; only OpenCode has none for a model it
cannot find, so there it is `sign_in` when OpenCode lists no model of that provider. Checked on 2026-12-27 without a sign-in and
with a made-up key; one that expires in the middle of a run was not tried. Codex would go on trying for 15 s, and is
stopped at the third refusal in a row of its main thread. yoke refuses no run because `detect()` says `signedIn: false`: OpenCode answers
without one, on its own free models.

**`defer`** is how a person approves. The call is refused for now, the turn ends with `waiting_approval`, and the process
can exit. Later, possibly in another process, the app runs again with the same session, and the agent makes the call
again.

The model makes that second call, so it can differ from the first. **An approval covers one call: that exact tool, with
that exact input, in that session.** `waiting_approval` carries the call that was deferred. On resume every call goes to
the gate as usual; the app allows the one that matches what the person approved, once, and anything else is a new
question. yoke provides the comparison (`approvedOnce`), so that each app does not write its own.

**`maxToolCalls`** ends a run that goes in circles: a small model was seen making the same allowed call for three minutes.
It counts calls and not turns, because the agents count turns differently, Codex has no limit on them, and yoke sees every
call. The one over the limit is refused, whatever the gate would say, and the run ends with `limit`. `limitedBy` tells it from a
limit of the agent or the account, on `done` and in the trace. Left out, there is none. A limit on cost is not there: Codex reports none, and the others only an estimate.

**`run.send(text)`** says something to the agent while it works, in all five agents. Each message has one of three ends, so
that an app neither loses one nor gives it twice: it is not taken (`undefined`: the run is over, ending or paused); the model
answered after it had it (`message_seen`); or the run ended first, and `done.unseen` names it. There, `inSession` says whether the
agent had already written it in the session, where the next run finds it. Tried on 2026-12-28 with the real agents and a scripted
model (`test/live/messages.test.ts`):

- It arrives at the agent's next step: with the result of the command or the app tool that is open, never in the middle of it. While
  the model has said nothing yet, Codex asks it again with the message.
- One that comes with the last words starts another turn in Claude Code and Muse, and another step in Codex. The run waits for it.
- When a turn is interrupted, Codex drops what waits; Claude Code would go on with it in a new turn, so yoke has it dropped.
- Muse keeps it, also when the turn fails, and would run it at the start of the session's next run, before that one's prompt. So yoke takes it
  back (`turn/unqueue`). It cannot when the app itself was killed: the next run then first answers that message, and ends with its own prompt.
  When that answer fails, so does the run.
- When a person is asked, the refusal reaches the agent just before the interruption and may take a waiting message along. It is
  then reported as in the session, or as seen.
- When the agent's program dies, `inSession: false` is what yoke knows, not a proof.
- It is only words: Claude Code runs no `/command` and reads no `@file` from it.

It is Codex's `turn/steer`, with yoke's id on the message, and in Claude Code another user message on the input that is open, which
`--replay-user-messages` gives back as it is taken up. In Muse it is `turn/start` with `ifBusy: 'steer'`, which also covers a turn that has just ended, where
`turn/steer` is refused.

ACP, which drives OpenCode, has no such thing. But OpenCode's plugins have, so yoke's plugin asks yoke for the app's messages, one at a time, and
gives each with `ctx.session.prompt({ sessionID, text, delivery: 'steer' })`. That puts it in the session's inbox; `session.inbox.delivered` says that
a step took it along, and the first word of that step that the model has it. Tried with 2.5.1:

- **What is in the inbox when the run ends stays there**, also when the app was killed, and OpenCode gives it to the model together with the next
  prompt, in the same request. A plugin has no way to take it back. So yoke says `inSession: true` as soon as OpenCode has it.
- **After a stop** a message would begin another turn. So yoke gives none any more, and waits for the one on its way before it interrupts.
- **When a turn fails with a message in the inbox, OpenCode begins another with it.** The run waits for that one, and ends as it does. ACP says nothing
  of what the model says there, so yoke's plugin tells it.
- **When OpenCode does nothing with one** for 3 seconds after a turn, the run ends all the same. When it has not said within a second of a stop
  that it has one, `inSession: false` is what yoke knows, not a proof.

In Antigravity a message is a second `session/prompt` over ACP. It is taken into the turn, and the prompt before it is then answered at once,
so the run ends with the answer to the last. Two sent together can change places, so yoke sends one at a time, and
the next once there is a sign that Antigravity took the one before. Tried with 1.6.5:

- The model has it at its next step, or once it has said what it was saying. A hook before each request to the model tells which messages were in it.
- One that comes while the turn ends is answered in the same run, also when Antigravity's `Stop` hooks are running.
- One that Antigravity has taken is in the session, also after a stop: `inSession: true`. One still on its way at a stop can begin a turn after it: yoke
  then stops that too.

**`tool_open`** comes every 30 seconds for each call without a result. It is yoke's own, the same for every agent: Codex sends a
command's output as it comes, so nothing for a silent one, and Claude Code has a progress message of its own. It says that the
call is open and the agent's program is there, not that the work advances. While the model thinks, with no call open, there is none.

**`usage`** has the run's totals so far, whenever the agent says more, so that an app can hold a run to a budget: it stops the run, since
yoke has no limit of its own on tokens or cost. It is not a hard limit. Codex gives its counts after each answer of the model, and only
once the calls in that answer have ended: what one answer uses, and a call that waits, come before the app can know. Claude Code gives
its totals with its result, so only at the end, or between two answers when a message or a background task has it go on. Nothing is told twice,
and `done.usage` has the last word.

**`env`**, in the options of `runner()` and of `detect()`, changes the environment the agent is started with, which is
otherwise the app's: a variable to add or replace, or `undefined` to leave one out. It serves an app with several accounts of
the same person, each in a folder of its own, and one whose own variables must not reach the agent's commands. What yoke sets
itself comes last, and Claude Code's SDK takes out `NODE_OPTIONS` and `DEBUG`. Not an option of each run: a session belongs to the account it was started with.

**`onTrace`** gives the app two records of each run, one as it starts and one when it ends: a run can last hours, and one
whose app was killed would otherwise leave no sign of it. A `start` without its `end` is a run still going, or one that
was cut off. Nothing is sent anywhere.

```jsonc
{ "type": "start", "v": 1, "id": "9f2c…", "traceId": "task-42", "agent": "codex", "startedAt": 1798329600000, "resumed": false }
{ "type": "end", "v": 1, "id": "9f2c…", "traceId": "task-42", "agent": "codex", "startedAt": 1798329600000, "resumed": false,
  "session": "0199…", "agentVersion": "0.180.0", "model": "gpt-…", "durationMs": 48210, "setupMs": 900, "firstOutputMs": 3100,
  "ok": true, "status": "success", "toolCallCount": 7,
  "gate": { "asked": 7, "allowed": 6, "denied": 1, "deferred": 0, "failed": 0, "waitedMs": 12 },
  "usage": { "inputTokens": 81200, "outputTokens": 960 } }
```

- **The names are byok's** (`AITrace`) where they mean the same: `v`, `id`, `traceId`, `startedAt`, `durationMs`,
  `firstOutputMs`, `ok`, `usage`, `usagePartial`, `failure.kind`. One `traceId` given to both follows a task through both.
  yoke has its own type and does not depend on byok.
- **What the run was about is not in them:** no prompt, answer, tool's name or data, folder, key, or agent's sentence.
  Models, ids and versions are kept only when shaped like one, which is a filter and not a proof.
- **They never change a run.** `onTrace` is not waited for, and what it throws is ignored. A run refused before it starts (a
  `YokeError`) has none.

## What each agent can guarantee

Agents are not equal, and an app must be able to rely on what yoke says. Each runner declares:

| | Meaning |
| - | - |
| `gate` | `every-call`: nothing runs without asking the gate. `partial`: some calls are not asked about. `none` |
| `resume` | a session can be continued from another process |
| `hostTools` | the app's own tools can be offered |
| `usage` | `tokens`, `cost`, or `none` |
| `send` | the app can say something to the agent while it works |
| `readOnly` | a run can be held to reading |
| `mcpServers` | the app can choose MCP servers for a run |

**An app that passes a `gate` gets an error, before anything starts, from a runner that is not `every-call`.** It can
accept less only by saying so (`acceptGate: 'partial'`). Running ungated by accident is the worst thing this library could do.

**The gate is the app's code, not a question to the user.** It is asked about every call and normally answers at once,
from the app's own policy. A person is asked only when that policy answers `defer`.

Approving a command covers what the agent later types into it while it runs. An app that does not want that refuses
interactive programs, such as a bare shell.

`gate` is what holds for this run, on this machine, and not a constant of the agent: the user's own configuration can
allow calls before yoke hears of them (see Codex below). A runner says `every-call` only when it has closed that.

**Versions.** `detect()` gives the version yoke was tested with and whether the installed one is `older`, `tested` or `newer`, so
that an app can ask its user to update, or say that a version is not tested yet. yoke updates neither the agents nor itself, and
does not look up the latest: the agents are the user's, and yoke is a dependency of the app.

**Models.** `models()` gives what the agent itself lists, for a model picker: Claude Code's `supportedModels()`, `model/list` of
Codex and Muse, `opencode models`, `agy models`. No prompt is sent and no session is opened. The agent is started in the temporary folder, so a project's
own settings do not count. The default is what a run without `model` uses: in Codex and Muse the user's own choice when they made one,
in Claude Code its own, since yoke leaves the user's settings out (with `userSetup` their choice counts, and is not shown here).
OpenCode and Antigravity do not say. What a provider sells beyond that, with a key, is byok's.

## How each agent is driven

| Agent | Through | First version |
| - | - | - |
| Claude Code | Claude Agent SDK, with its `PreToolUse` hook as the gate | yes |
| Codex | `codex app-server` (JSON-RPC over stdio), with its own tools, and its `PreToolUse` hook as the gate | yes |
| OpenCode | `opencode acp` (Agent Client Protocol), with a small plugin of yoke's as the gate | yes |
| Muse | `muse serve` (its own protocol, JSON-RPC over stdio), with its `PreToolUse` hook as the gate | yes |
| Antigravity | `agy acp` (Agent Client Protocol), with its `PreToolUse` hook as the gate and its permission requests as a second lock | 0.2.0 |

**The app's own tools** are served by yoke itself, as an MCP server on loopback behind a random token, for the length of
the run. The gate is asked inside that server, so no agent can skip it for those tools.

**`mcpServers`** gives an agent servers for one run, as programs. Tried on 2026-12-28 with the real agents, a scripted model
and a small server (`test/live/mcp-servers.test.ts`), new session and one that goes on:

- The gate is asked about each call by the hook, as `mcp__<the app's name>__<tool>`, with its input. So it is about the agents' own tools that
  read what a server offers. The same name in every run lets an approval match.
- The agent has the server as `yoke_app_<name>`. Not a name made for each run, as first planned: Claude Code keeps the tools of the earlier run in the list
  of a session that goes on, and the model then calls those that are gone. The app's own `tools` had the same fault there, and now have one name too,
  but with `userSetup`.
- Codex opens no session when one does not start (`required`). Claude Code would, so yoke waits until it says that each is connected.
- Codex asks yoke once more about each call, and gets a yes only for one the hook let through. So nothing runs when the hook did not. Its
  hook leaves out a `_` that a tool's name begins with, so a tool such as `_read` is always refused there: the gate could not tell it from `read`.
- An image reaches the model in both. The server is gone after the run, after a stop, and after the app is killed. One that
  does not want to stop outlives Codex and OpenCode, always or when it was still starting. So yoke notes what the agent has started before it
  stops it, and kills what is left a second after. It cannot when the app itself was killed, when the agent's program died by itself, or where there is no `/bin/ps`.
- Codex does not give it yoke's token, and only a few variables of the environment.
- OpenCode calls a tool `<server>_<tool>`. The name yoke gives the server keeps its `-` there, so that the first `_` after it ends it.
  It says when a server is connected and why one is not, and yoke's plugin waits for that and for its tools before the prompt.
  One that is connected and gives no tools in 10 seconds is said to have none in the log, and the run goes on.
- OpenCode keeps what it has compiled of a plugin in its cache, for good. So a run's own values, keys among them, are in a file beside
  the plugin, which goes with the run.
- Muse starts the servers with the turn, after the prompt is in the session, and gives each 30 seconds (measured, 1.5.5). When one
  fails, it asks no model. It takes servers only in a folder it trusts, with what that brings: see Muse below.
  A server of the user's with the name of one of the app's could be taken for it at the gate: its calls are refused.
- Antigravity says nothing of a server that does not start, and goes on without it. So yoke starts them itself, and gives Antigravity each over
  loopback, as the app's own tools. It waits until Antigravity has asked for their tools before the prompt.
- When a server has two tools whose names differ only in a character an agent does not take, such as `go.to` and `go_to`, the gate can be shown
  the name of the one for the other in OpenCode and Muse. In Codex and Claude Code none of the two, or only the one shown, can run.

## What the prototype showed

Throwaway code from 2026-12-26, since deleted. Six scenarios, on one Mac,
with short tasks. Versions: Codex 0.180.0, OpenCode 2.0.29, Muse 1.5.5.

- **Codex passes all six** with `approvalPolicy: 'untrusted'`: its own tool, a gated command, a refusal, pause and
  resume in a new process, stop, usage. File edits are asked about too. Approval requests alone are not
  `every-call`; with a hook they are: see below.
- **OpenCode passes all six** with `permission: { "*": "ask" }`. Two traps: the first prompt must wait until OpenCode has
  listed the app's tools, and several started at the same moment failed.
- **Muse does not ask.** Over ACP it ran a command that was meant to be refused, without a permission request, in its
  default mode and in `promptUnmatched`. It has an AI "approval judge" that may be answering in the app's place; no way
  to turn it off over ACP was found. With `muse serve` and a hook it does: see below.
- **agents-wire 0.1.0 was tried first and does not fit.** It bundles an older Codex, which refused the current model, and
  its resume always starts a new session.

### Codex at the gate

Checked on 2026-12-26 with Codex 0.180.0 on a Mac with a real user configuration. The table is for
`approvalPolicy: 'untrusted'`; the runner uses `'on-request'`, see "The sandbox".

**Approval requests alone leave gaps.** Codex sends one only when it thinks approval is needed. **A `PreToolUse` hook
closes them**, and Codex keeps its own tools, as Claude Code does.

| Call | Approval request | Hook |
| - | - | - |
| Ordinary shell commands, harmless ones included | asked | asked |
| File edits (`apply_patch`) | asked | asked |
| A command allowed by the user's own rules (`~/.codex/rules/`) | **not asked** | asked |
| A tool of a user's MCP server set to `approval_mode = "approve"` | **not asked** | asked |
| Built-in web search | **not asked** | asked |
| A subagent: starting it, and the commands it runs | not tested | asked |
| Text typed into a command that is already running | not asked | **not asked** |
| Codex's JavaScript tool | not asked | not asked; it has no `fetch`, `require` or `process`, and could not import `node:fs` |

A refusal from the hook stopped the call each time. Pause, then resume in a new process, works with it.

How the hook is set up, all of it for one session and none of it written to the user's files:

- It is passed in the session's `config.hooks`, with `onFailure: 'block'`. Without that, a hook that fails lets the call
  through. With it, the call was refused when the gate's connection was cut.
- Codex runs only hooks it trusts. Start a temporary thread, read the hook's hash with `hooks/list`, and pass it as
  `hooks.state.<key>.trusted_hash` when starting the real one. `--dangerously-bypass-hook-trust` is not needed, and
  would trust other hooks too.
- The same `hooks.state` turns the user's own hooks off, with `enabled: false`.
- The user's hooks are turned off before the temporary thread too, since some run when a thread starts.
- The hook can only refuse or stay silent. Codex then asks again about some MCP calls (`mcpServer/elicitation/request`):
  yoke accepts that for a call the hook let through, and declines everything else an MCP server asks, such as a form. The
  prototype accepts them all.
- The app's tools have a server name of their own for each run, so that no server of the user can pass for it.
- Calls on another machine are refused: the gate could not be shown where they run.

**Codex writes to the user's config.** Starting a session with write access in a new folder adds that folder to
`~/.codex/config.toml` as trusted, for good. Passing `projects: { <cwd>: { trust_level: 'untrusted' } }` in the session's
config, on the temporary thread too, prevented it. yoke must always do this.

**The user's setup:** MCP servers are turned off with `mcp_servers: { <name>: { enabled: false } }` (the dotted key had no
effect). Web search stays on, and the gate is asked about it; `web_search: 'disabled'` would turn it off.

**Also tried: isolated mode** (`isolatedDynamicTools`), where Codex has only the tools the client supplies. It works, but
yoke would have to write every tool, and by Codex's source its sessions cannot be resumed. Not used.

**The sandbox.** Codex runs commands in its own sandbox: they write in the folder and the temporary folders, and have no
network. When it wants to run one outside, only the approval request says so, not the hook, and under `'untrusted'` even
that can look like an ordinary one. Under `'on-request'` Codex sends one only to leave the sandbox. So each is a second
question to the gate, about the same call with `outsideSandbox: true` and, in `runs`, the exact command. The sandbox is a help and not a guarantee.

**The user's rules took commands out of it, unsaid.** A command allowed in a `rules` folder (of `~/.codex`, `/etc/codex`, or a
trusted repository) ran outside the sandbox, and only the hook was asked. `codex exec` has `--ignore-rules`; the app server has
nothing like it. So the sandbox is now a **permission profile**, sent with the session's configuration and chosen with
`permissions` on `thread/start` and `thread/resume`. By Codex's source, a rule does not take a command out when the profile denies
the reading of something. Checked on 2026-12-28 with Codex 0.180.0, on a Mac and on Ubuntu 26.04, new sessions and resumed ones:

- The denied thing is an empty folder made for the run. It must exist: on Linux an approved command did not start otherwise.
- **An approved command still has no network**, unless the app opened it: Codex keeps the profile's network. It can write anywhere, but
  is still in the sandbox: where that does not start, as in most containers, it does not run either, and it cannot start one of its own.
- A command that a rule allows cannot leave at all: Codex does not ask, and keeps it in.
- Chosen this way, the profile holds whatever `sandbox_mode`, `sandbox_workspace_write` or `default_permissions` the user has
  set. A profile of theirs with the same name is merged into it, so its name is new for each run.
- Codex says which profile is active and what is open: if either is not as asked, the run ends before the prompt.
- `userSetup: true` leaves the denied folder out, so the rules work as in the user's own Codex, and an approved command has no
  sandbox at all.
- Two features of Codex, both unfinished and off by default, let the model be given more access for the calls that follow. yoke keeps them off, since
  those calls would leave the sandbox without a question.
- The session keeps the profile's name. By Codex's source, the user's own Codex may then not be able to go on with it; yoke can.
- The sandbox does not start with a link in the project's path, so Codex is given the real one, which is then the `cwd` that the
  gate sees. The folder is marked as not trusted by both names.
- The folders of `write` are "runtime workspace roots", not paths of the profile, where `[` and `*` would make a pattern.
- Profiles are in beta, and `permissions` on those requests is marked experimental. `test/live/codex-sandbox.test.ts` checks all of this with the
  real Codex and a scripted model, so without an account: run it with each new version.

**`sandbox: { network, write, temp }` changes it for one run**, so that ordinary work does not have to leave it. Checked on 2026-12-27
on a Mac: closed, listening on 127.0.0.1 fails (`EPERM`), so does npm, and so does `git commit`, since Codex keeps the `.git` in a
folder it can write in closed. `network` opens the first two, but `npm install` also writes in
`~/.npm`: it worked with that folder in `write`, and with `npm_config_cache` in a temporary folder. `.git` in `write` opens the third, its hooks and configuration
included; a worktree needs its own folder in `.git/worktrees` named too. A link in `write` keeps the sandbox from starting, so
yoke follows it first, but refuses one inside `cwd`: a project could come with a `.git` that leads to the home folder. A session that goes on keeps the folders it had open, as its "runtime workspace roots", even when its
configuration no longer names them: yoke sets those too on each resume.
`temp: false` closes `/tmp` and `$TMPDIR`, which Codex leaves open.
Muse has a setting for the network when it starts; not used yet, and a `log` says so.

**`readOnly: true` holds a run to reading.** The run's profile then extends Codex's `:read-only` in place of `:workspace`, with the
same empty folder denied, so that the user's rules take nothing out. Checked on 2026-12-28 with the real Codex and a scripted model: nothing was
written in the project, its `.git`, outside or in the temporary folders, with an allow rule for the command, also in a session
that had written before. yoke itself refuses `apply_patch`, any request to leave the sandbox and any for more permissions, since a gate that
allows everything, or a run without one, would undo the promise. It also refuses the making of images, which Codex saves in its own folder
without the sandbox. The hook shows a command before Codex asks to run it outside, so the gate gets that first question. A web search is Codex's own, not a command's: the gate
is asked about it, as in any run. The run ends before the prompt unless Codex reports the
sandbox as `readOnly`, and `user` as who answers its requests: an organization can have Codex answer them itself (`auto_review`). In other runs that makes the gate `partial`. A shell heredoc fails: zsh writes it in a temporary file. Codex still writes its own session in `CODEX_HOME`.
Claude Code could leave out its tools that write, but not hold its shell to reading, so it is refused there.

**What the runner found:**

- A hook can wait: 75 seconds changed nothing. Codex tells the model that the call is pending.
- Codex says nothing of a call the hook refuses, so yoke reports it itself.
- The commands Codex runs are not given the token of yoke's gate (`shell_environment_policy`). On a Mac one can still read it from
  Codex's own process (`sysctl kern.procargs2`), as it can the app's environment, and use it when the network is open. That gets
  nothing past the gate, which is asked about each call; it can only make up calls, and so trouble its own run.
- **The user's own `~/.codex/AGENTS.md` cannot be turned off**, nor the roles they made for subagents, which can change a
  subagent's instructions and model but give it no more access. The runner logs either when there is one.
- **The project's own `AGENTS.md` and `.codex/` are not loaded**, because the folder is not trusted. An app that wants the
  project's instructions puts them in `systemPrompt`.
- `userSetup: true` loads the user's MCP servers, plugins and skills, but never their hooks: one could change a call after
  it was allowed.

### Linux

Tested on Ubuntu 26.04 (arm64) and in Debian containers (x86_64):

- The tests with stand-in agents pass on both.
- Claude Code: all live tests pass. OpenCode: all but those that need a sign-in or a paid model, which were not tried.
- Codex: its live tests pass once `bubblewrap` is installed. Its bundled copy is stopped by Ubuntu's AppArmor rule on user
  namespaces (`bwrap: loopback: Failed RTM_NEWADDR`), so every command in the sandbox fails. It fails closed: Codex can only
  ask to run the command outside, and that goes to the gate. yoke passes Codex's own warning on as a `log`.
- Muse: its live tests pass once an AppArmor profile lets it make its sandbox. It has a `bubblewrap` of its own, stopped by
  the same rule, and runs no command without it. The profile, in `/etc/apparmor.d/muse`, loaded with
  `sudo apparmor_parser -r /etc/apparmor.d/muse`:

  ```
  abi <abi/4.0>,
  include <tunables/global>

  profile muse @{HOME}/.local/bin/muse-bin-* flags=(unconfined) {
    userns,
  }
  ```

  It confines nothing, and is not for Muse alone: any program put in that folder under such a name escapes Ubuntu's rule,
  and whatever runs as a user can put one there. So it gives up that protection for every account with a home folder.
  Writing one user's path instead of `@{HOME}` keeps it to that account.
- Ubuntu 24.04 was not tried. By [Codex's documentation](https://learn.chatgpt.com/docs/sandboxing) it can need one more
  AppArmor profile, for `bubblewrap` itself.
- In a container with Docker's usual settings, Codex's sandbox does not start with either copy (`No permissions to create a
  new namespace`). OpenCode's gate was tried there with a free model, Claude Code and Codex signed out only, and Muse with its
  stand-in for a model only: whether its sandbox starts there is not known.

Not tested for any agent: Windows, long tasks. On Windows yoke stops only the agent itself, not what it started, and has no
process that stops the agent when the app is gone.

## Rules it must respect

- **Credentials.** yoke never reads, stores or forwards an agent's credentials. The user signs in with the agent's own
  command. What each vendor lets an app do with that is under [Terms](#terms).
- **Processes.** Every program yoke starts is stopped when the run ends, is aborted, or the app exits. An agent is asked
  to end before it is killed, because some (Codex) run commands that only they can stop. A small
  process beside each agent does the same when the app is gone, even killed outright. yoke adds no signal handlers to the
  app. Each runner's tests check that its agent's own commands are gone too.
- **Secrets.** Nothing yoke logs contains the loopback token or the app's environment.

## Risks

- **The agents change often.** Codex calls `app-server` experimental. `src/tested.ts` has the version each was tested
  with. `npm run test:live` runs the six scenarios against the installed ones, by hand for now: a scheduled job for it does
  not exist yet.
- **The user's own setup leaks in, and can bypass the gate.** Their global instructions, MCP servers and memory load by
  default. In Claude Code all of it can be turned off. In Codex the hook is asked in spite of the user's rules, and MCP
  servers, plugins and hooks can be turned off, but not its global instructions. In OpenCode all of it can. In Muse the user's
  hooks can, but not their MCP servers once the app gives tools or servers, nor plugins. In Antigravity nothing of it can.

### Claude Code at the gate

Checked on 2026-12-27 with Claude Code 2.1.358 and Agent SDK 0.3.358. **The `PreToolUse` hook is asked about every call
seen**: commands, files, web search, tool search, MCP tools, starting a subagent and what it runs. With
`onFailure: 'block'`, a hook that failed refused the call. It waited 75 s for an answer without trouble.

- **The prompt is sent as words** (`verbatimPrompts`). Otherwise it is read as if typed at the terminal: `/security-review`
  ran git commands and `@file` read a file anywhere, and the gate was not asked about either.
- **Commands in the text of a skill are asked about too**, by a hook of their own (`PreSkillShellCommand`): they run as
  the skill loads. Claude Code's own skills have some.
- **Another hook can change a call after the gate allowed it**: tried, and the changed command ran. So hooks from
  settings and plugins are always off (`disableAllHooks`), also with `userSetup`; the gate's own still runs. Hooks an
  administrator sets for the machine cannot be turned off: with one, the gate is only `partial`. yoke asks Claude Code
  with an SDK call that is not documented; without an answer, it is `partial` too.
- **Nothing starts on another machine**: `RemoteTrigger` is left out, and a remote subagent refused.
- **An older Claude Code is refused**, and so is one that does not confirm the hook. Newer ones are accepted.
- **A command is shown to the gate with its folder**, because Claude Code moves when a command does `cd`, **and without
  the model's description of it**, which is worded anew each time: an approval would not match. The `tool_call` event
  has it.
- **It can go on after it has answered**, while a subagent or a background command runs. The run waits for it, says so in
  a `log`, and still asks about its calls. A server started in the background keeps the run open until the app stops it.
- **A pause can come from a subagent.** Resumed, Claude Code first closes that subagent with an empty result, which is
  not the answer to the new prompt.
- **What a session used before is in its totals.** yoke takes it off, with an SDK call marked experimental; when that
  fails, a resumed run reports no usage.
- **Nothing of the user's or the project's is loaded:** settings, `CLAUDE.md`, `AGENTS.md`, MCP servers, plugins, skills,
  memory. Claude Code's own skills and system prompt stay, and the app's prompt is added to it. With `userSetup`, the
  user's part is loaded and the project's still is not. **What the user has set up then runs as they set it up**: their
  MCP servers and key helper are started, and a file named in a skill's text is read, without the gate. It is asked about
  each call the agent makes.
- **Tools that need a person at the terminal, or a later time, are left out:** questions, plan mode, scheduling. So are workflows,
  scripts that start agents of their own.
- Claude Code has no sandbox here: a command the gate allows runs with the user's own rights.

**Next to that earlier app's engine:** same hook, same way to pause (a refusal, then the same call again), same tools left out
for the user's setup. yoke adds the block on failure, the hooks turned off, the cost of the run alone, and the wait for
subagents. **What that engine has and yoke does not yet:**

- a limit on the cost of a run (its limit on turns is `maxToolCalls` here, which counts calls);
- moving a session from one sign-in to another (`env` chooses one);
- the project's own setup in a checkout, with a choice of skills;
- a choice of the built-in tools the model sees;
- its own system prompt in place of Claude Code's;
- Claude in Chrome.

### OpenCode at the gate

Checked on 2026-12-27 with OpenCode 2.5.1, and its source at that version. An older one has the gate `partial`.

**Its permission requests are not enough**, which is what the prototype used. A rule the user once saved with "always"
lets a call through without asking, and a refusal ends the turn instead of telling the model. **A plugin closes that**:
OpenCode calls its `tool.execute.before` for every tool call, also those of subagents and of its script tool. When the
plugin fails or cannot reach yoke, the call is refused. The gate may take
long: OpenCode and Claude Code waited 7 minutes for a call of an app's tool, which yoke keeps alive by saying that it is
still coming. Codex keeps the call too, but its model gave up asking after 5: pause (`defer`) for what a person decides.

- **The plugin is yoke's own, for one run**: a file in a temporary folder, named in `OPENCODE_CONFIG_CONTENT`. Nothing of
  the user's is written to. The prompt is sent only once the plugin has said it is there; without it nothing runs, also
  with `'ungated'`.
- **Two locks.** OpenCode's own permission check is answered by the same plugin, and only for a call the gate let through.
  Anything it still asks its client is refused.
- **The user's and the project's plugins are always off**, also with `userSetup`: one could change a call after it was
  allowed. A policy keeps OpenCode from reading their files, which would already run what is in them. If another plugin is active
  all the same, set by an administrator for instance, the gate is only `partial`.
- **Nothing of the user's or the project's is loaded:** instructions, agents, commands, skills, MCP servers. A
  formatter or a shell of the user's is never used, also with `userSetup`: it runs with a call, and the gate is not shown it.
  The user's providers and models are kept, since the app may name one. An `AGENTS.md` in a subfolder is still read when
  the agent reads a file next to it.
- **With `userSetup`** the user's part is loaded, and OpenCode's script tool (`execute`), which is how it calls MCP tools. The gate
  is asked about the script, then about each call it makes. A script can also reach the network: its text shows that.
- **The prompt is sent as words.** Otherwise `/name` runs a command. yoke marks the prompt, and the plugin takes the mark off.
- **OpenCode's own server goes on with sessions that look interrupted**, whenever it starts: also with one whose app was
  killed, or is still running it. No gate is asked there. So yoke's sessions and their subagents have agents that only its
  plugin knows (`yoke-gated-build`), and that server stops with "Agent not found" before it calls a model. To go on with such a
  session by hand in OpenCode, choose another agent in it. The gate is shown the usual names.
- **Subagents always work in the background**, and wake the session when they are done. The run ends when nothing is at
  work any more, also no command that took longer than its time (2 minutes, unless the model says otherwise) and so moved
  to the background. A call that asks for the background itself, such as for a server, would keep it from ending: it is refused.
- **A command that never ends by itself keeps the run going**, such as a server the model starts without asking for the
  background: the app ends the run with its `signal`. A log says that the run is waiting. What still works in the
  background when a run is stopped or pauses is lost, subagents too: the session goes on without their report.
- **When OpenCode loses the app's tools** the run is an error. It happened once in a few hundred starts, and the model
  answered that it had no such tool. Why OpenCode loses them is not known.
- **Experimental features and automations are off** in yoke's OpenCode: some work on another machine or in another folder
  than the gate is told. For the same reason the model has no tool to move the session to another folder. A user's automation that is due while a run is on can be up to an hour late.
- The agent's commands can read the plugin's file, and with it send yoke false results or usage. They cannot let a call through.
- **`detect()` asks `opencode auth list --standalone`.** Without that word, OpenCode leaves a server running.
- Its questions to a person are left out. Sessions are titled with the start of the prompt, which saves a request.
- OpenCode has no sandbox: a command the gate allows runs with the user's own rights.
- Eight started at the same moment all worked, where the prototype failed.

### Muse at the gate

Checked on 2026-12-27 with Muse 1.5.5. An older one has the gate `partial`.

**Its approval requests cannot be the gate**: a model of Muse's own answers them, and reads and edits are never asked
about. **Its `PreToolUse` hook is asked about every call**: commands, reads, edits, searches, workflows, MCP tools, and all
that of its subagents. yoke gives the hook for one run with `-c hooks=…` and sets the approvals to `allowAll`, so that nothing
but the gate decides. What Muse still asks outside of a call is refused.

- **A hook that fails lets the call through.** So it has an `onFailure` of its own that always refuses: after a crash, a
  time-out, or when the program is missing. That has to be one handler; written as a word or a list, Muse skips the hook
  altogether. As a second lock, the run ends with an error when a call was made that the hook did not let through, or when
  the model answers and yoke's hooks did not run.
- **Muse gives a hook no environment, and its sandbox lets commands write in the temporary folders.** So the hook is wholly in
  the command Muse was started with, but for the token, which `ps` would show: that is in a file. A command that changes the
  file makes the hook fail, and so every call after it is refused. One that reads it can ask the gate, or say false things of how a
  subagent's call ended; it cannot answer for the gate.
- Muse has hooks that a client answers over the same connection, but it waits 10 seconds for them at most. A person takes longer.
- **yoke's hooks take the place of the user's**, though `hook/list` still names theirs.
- **An app's tools need a folder Muse trusts.** In any other it leaves them out without a word. So yoke passes
  `--trust-workspace` when there are tools, MCP servers of the app's, or `userSetup`, and only then. Trust also loads the project's instructions, skills
  and hooks, and starts the user's own MCP servers; no way to leave those out was found. The gate is asked about their calls.
- **It would also start what a project's `.mcp.json` names**, from the folder up to the repository's. Nothing asks about that,
  so the gate is then `partial`. It starts them with the session, so when the app does not accept that, yoke refuses the run
  before one is opened. Other files were tried and started nothing:
  Muse's own settings in the project, and those of Claude Code, Codex and editors.
- **The user may have trusted the folder in Muse before**, and then all of this holds without tools too. Muse does not say so. But
  it opens no session, and starts nothing, when `-c` names a server the project has, and in a folder it does not trust such a
  name does nothing. So yoke gives it the names in the project's `.mcp.json`. When they cannot be read, the gate is `partial`.
- **The project's hooks are turned off one by one**, by the key a first start gives. `hook/list` is wrong about which are
  on, in both directions, so what is checked is that it names no other. If it does, the run is an error.
- **Muse runs internal calls** through the same hook (`submit_reminder_decision`, `nothing_to_do`, `submit_result`). The
  app is not asked about those three, nor told.
- The gate is not shown the `description` the model gives a command: it words it anew each time, and an approval would not
  match again.
- Muse can end its turn while a subagent or a background command works, and take another when it is done. yoke waits until Muse
  says that the session is `quiescent`. A server started in the background keeps the run open until the app stops it.
- Muse says nothing of a subagent's calls. A `PostToolUse` hook tells how they ended.
- **It can write to the user's own memory** (`add_memory`), for all their projects with `scope: 'personal'`. The gate is asked, and
  an app will mostly refuse it: "remember this" in a prompt was enough for Muse to do it.
- **It always reads the user's own rules and memory**, and the memory committed in a project, in any folder. There is a setting
  for parts of that (`prompt.surfaces`), but the names it takes were not found in its documentation.
- By default Muse goes on without the answer of an MCP tool after 4 minutes. That is off, and a call may take a day. The
  hook was seen to wait 20 seconds; longer was not tried.
- `--contributor-mode off` is always passed: otherwise Meta may train on what is sent, by the user's own setting.
- Muse's sandbox stays on. Its observers, small agents that watch each turn, use some tokens and can add seconds at
  the end; they are in the usage.
- `detect()` asks `account/read` and looks at its state only.

### Antigravity at the gate

Checked on 2026-12-29 with Antigravity 1.6.5, on macOS. An older one has the gate `partial`. All of it was tried with the real one, by running it.

**Its `PreToolUse` hook is asked about every call**: commands, reads, edits, web, MCP tools, and all that of its subagents. It tells the
model why a call was refused, and the model goes on. **But a hook that fails, or takes too long, lets the call through.** So there are two:

- One only answers `force_ask`. Then Antigravity asks over ACP too, whatever the user has allowed in it. yoke says yes there only to what
  its own hook let through. When that hook failed, the answer is no, and the run ends with an error. ACP alone would not do as the gate: a
  refusal there ends the whole turn.
- The other asks the app. It has a week: it was seen to wait 205 seconds, longer was not tried.

**A hook of the user's can change a call after yoke's was asked.** The request over ACP has the call as it will run. An approval is for one
request, with that tool and that input. When it is not what was approved, the run ends with an error before it is made.

- **The hooks come with a folder of yoke's own** (`--add-dir`), so neither the project's files nor the user's settings are touched. The
  token is in a file there. A command that changes it makes the hook fail, and so the run.
- When the model answers and yoke's hooks did not run, or a call ran without having been let through, the run is an error.
- `session/set_mode` with `default`: by itself a session has the mode the user chose, which may let edits through.
- **It starts what a project sets up, and asks nobody**: hooks, MCP servers and plugins in `.agents`, `.agent`, `_agents` or `_agent`, in
  the folder and each one above it up to the repository's, and what a `.gemini/config.json` leads to. An agent or a workflow of the project's can
  bring more. So the gate is then `partial`, and when the app does not accept that, yoke refuses the run before Antigravity is started.
- **It always starts what the user has set up**, in `~/.gemini/config`. No way to leave that out was found; a `log` says so.
- **It always reads instructions**: the project's `AGENTS.md`, `GEMINI.md`, `.agents/rules` and skills, and the user's own.
- **A call to an MCP server is given up after 180 seconds**, whatever the server sends meanwhile. So the gate is asked about the app's own
  tools in the hook, before the call is made, and only the tool's own work counts.
- It writes what a server offers in the user's folder, under the server's name, and its model reads it there. yoke's names have a mark of
  what is offered, so that two runs do not mix theirs up and the same tools make one folder. Those reads are not asked about.
- **Its browser is the user's own Chrome.** yoke refuses it, and `ask_question`, which nobody can answer.
- The app is not asked about what Antigravity calls to run itself: its list of steps, messages between its agents, and looking at a
  command it started or stopping it. Typing into one is asked about.
- The gate is not shown the summary the model gives of a command, nor how long it will wait for it: both change each time, and an approval
  would not match again.
- `/name` at the start of a prompt runs a command of Antigravity's own. yoke puts a character of no width before it.
- Its turn ends once its subagents and background commands have.
- It has a sandbox, off by default. yoke leaves it as the user set it.
- `detect()` runs `agy login --status` and looks only at whether it went well.

## Terms

Read on 2026-12-27, Google's on 2026-12-29. This is a developer's reading and not legal advice; terms change, so read them again before an app
ships.

**What an app does, to be within all of them:**

- It runs the agent the user installed, unmodified, with the user's own sign-in, on their machine or one only they control.
- One person's sign-in works for that person only: never for another user, a team or the app's customers.
- It never sells, resells or pays for the usage, and never offers the vendor's login as its own.
- It asks the user before an agent works in the background or on a schedule.
- For a server that works for several people, or CI, it uses API keys.
- It has its own name and logo, and says in plain words which agents it runs.

| | Claude Code | Codex | OpenCode |
|---|---|---|---|
| The program | Anthropic's own terms, unmodified only | [Apache 2.0](https://github.com/openai/codex/blob/main/LICENSE) | [MIT](https://github.com/anomalyco/opencode/blob/dev/LICENSE) |
| An app may run it | yes, under the commercial terms | yes, the documentation is written for it | yes |
| With the user's subscription | yes, signed in to Claude Code by the user | in a free, local app: likely; in a paid or hosted one: **ask OpenAI** | the rules are those of the provider the user connected |

**Claude Code.** Anthropic's [page](https://code.claude.com/docs/en/legal-and-compliance) lets a product run it when the
product's maker agrees to the commercial terms, leaves the program and all its ways to sign in as they are, and does not
pay for, resell or stand between the user and their usage. It does not let an app offer Claude login, or send requests
through a user's plan itself.

**Codex.**

- The [app-server](https://learn.chatgpt.com/docs/app-server), which yoke uses, is documented as the way to put Codex
  "inside your own product", and the [SDK](https://learn.chatgpt.com/docs/codex-sdk) to "integrate Codex within your own
  application". With an API key nothing more is needed than the [services agreement](https://openai.com/policies/services-agreement/).
- With a ChatGPT plan, the [terms of use](https://openai.com/policies/row-terms-of-use/) hold for the user (those for
  [Europe](https://openai.com/policies/eu-terms-of-use/) say the same here): no sharing of the account, and no "automatically
  or programmatically" extracting output. Codex has its own commands for scripts, so that can hardly mean them, but no
  text says so.
- **No text was found on an app that starts a Codex the user has signed in to themselves.** The nearest are the
  [Sign in with ChatGPT terms](https://openai.com/policies/sign-in-with-chatgpt-terms/), for apps that offer that login. yoke
  does not, so they do not bind it as written, but they show what OpenAI accepts: requests from the user's own machine or
  one only they control, for that user, with their express consent for background work, no pooling or reselling, and no
  payment to the app for the use of the plan. OpenAI [describes](https://developers.openai.com/siwc/token-sharing-open-source)
  it for open-source and locally hosted apps, and has a form for paid or remotely hosted ones.
- OpenAI wants an app to name itself in `clientInfo`, and to write to them when it is meant for enterprise use. An app gives
  its name with `runner('codex', { app: { name, title, version } })`; left out, it is `yoke`. Claude Code puts it in its
  requests too. OpenCode is told, and does nothing with it. A name has only letters, digits, `_` and `-`: Codex puts it in
  the text its own version is read from, and an old Codex must not pass for a tested one.

**OpenCode.**

- Its [terms of use](https://opencode.ai/legal/terms-of-service) are for the website and the hosted services. They say
  that the program itself is under its open source license alone.
- They do hold when the user's models come from OpenCode (Console, Go): for the user's "own internal use", "not on behalf
  of or for the benefit of any third party", and no account, key or credit made available to others. They also forbid
  "processes that run or are activated while you are not logged into the Services". What that means for scheduled work by
  a signed-in user is not clear.
- [Go](https://opencode.ai/docs/console/go/) is for traffic like that of a coding agent. yoke runs OpenCode itself, so it is.
- With another provider, that provider's terms hold. A ChatGPT plan connected in OpenCode is the same question as above.

**Muse.** Meta's [terms](https://dev.meta.ai/legal/terms-of-service) let a subscription be used only with Muse Code itself,
which is what yoke runs, and not on behalf of third parties. They forbid reverse engineering, so what is written here comes from
its documentation, its own `--help` and schema, and from running it. They were not read for an app that is sold: ask Meta first.

**Antigravity.** Google's [terms](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq) let the unmodified CLI be run by
other programs, through [ACP](https://antigravity.google/docs/cli/acp) and its [hooks](https://antigravity.google/docs/hooks), with the user's own
sign-in. They forbid using that sign-in's tokens in anything else, which yoke never sees. They were not read for an app that is sold.

**Names and logos.** The first three allow plain words such as "runs Codex". [OpenAI](https://openai.com/brand/) and Anthropic
do not allow their names or logos in the app's own name or logo, or anything that looks like an endorsement. OpenCode has
["Works with OpenCode" badges](https://opencode.ai/brand); a project with "opencode" in its name must say that it is not
theirs.

**To ask before an app that is sold, or hosted, uses these with a subscription:**

1. OpenAI: may a paid app start the Codex a user has installed and signed in to with their ChatGPT plan?
2. OpenCode: may a signed-in user's app start runs on a schedule with Console or Go models?

## Decisions

1. **Claude Code:** the installed one. If it is missing, an error, never the SDK's own copy.
2. **Dependencies:** none for the library. The Claude Agent SDK is an optional peer dependency, needed only by apps that
   use Claude Code.
3. **The user's own setup:** off by default, so an app behaves the same on every machine and nothing bypasses the gate,
   with an option to load it.
4. **Public or private:** public, from 0.1.0, under byok's license (Apache 2.0).

## Order of work

Steps 1 to 5 are done, on macOS.

1. Agree on this spec.
2. The contract, the app's tools server, the gate with pause, and the six scenarios as a test suite with a fake agent.
3. Codex, with the cases in "Codex at the gate" as tests.
4. Claude Code, checked against that earlier engine.
5. OpenCode. Muse came after it, then Antigravity.
6. Apps move to yoke, each only once it loses nothing.
7. Linux and a container, then Windows.
