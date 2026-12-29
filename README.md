# yoke

**One import to run the coding agents already installed on a machine: Claude Code, Codex, OpenCode, Muse and Antigravity.**

Your app gives an agent a prompt, a folder and a gate: a function that is asked before every tool call the agent makes, such as
a command, an edit or a search. The agent works on the user's own sign-in, which yoke never reads.

The sibling of [byok](https://github.com/amenophis1er/byok): byok brings the models, yoke drives the agents.

```ts
import { runner } from '@amenophis1er/yoke';

const run = runner('claude-code').run({
  prompt: 'Fix the typos in the docs folder.',
  cwd: '/path/to/project',
  gate: (call) =>
    ['Read', 'Glob', 'Grep', 'Edit'].includes(call.tool)
      ? { decision: 'allow' }
      : { decision: 'deny', reason: 'Only read and edit files.' },
});

for await (const event of run) {
  if (event.type === 'text') console.log(event.text);
  if (event.type === 'done') console.log(event.status);
}
```

Here the agent can read and edit files, and run no command. For another agent, change the name, and the names of the tools: each
agent has its own.

> [!WARNING]
> **Allowing a command allows all it does.** Claude Code, OpenCode and Antigravity have no sandbox here: a command runs with the
> user's own rights. Codex and Muse have one, which helps but is not a guarantee. Read
> [what to know before you rely on it](docs/guide.md#what-to-know-before-you-rely-on-it).

## Install

```sh
npm install @amenophis1er/yoke
```

It needs Node 22 or later, on macOS or Linux; Windows is not supported yet. It also needs at least one of the agents, installed and
signed in with its own command. The package is an ES module. yoke is young: while it is on 0.x, a minor version can break your code. The
[changelog](CHANGELOG.md) says when.

For Claude Code, also install `@anthropic-ai/claude-agent-sdk` in your app. On Linux, Codex and Muse need
[some setup](docs/guide.md#linux), and Antigravity has not been tried.

To see it work first, clone this repository, then run `npm ci` and `npm run example`. It gives the first agent that is signed in a small
task in a temporary folder, on your own account. It needs Node 22.18 or later.

## The agents

| Agent | Tested with | Reports | Sandbox | Read-only runs |
| - | - | - | - | - |
| Claude Code | 2.1.358 | tokens, cost | no | no |
| Codex | 0.180.0 | tokens | yes, you can open it | yes |
| OpenCode | 2.5.1 | tokens, cost | no | no |
| Muse | 1.5.5 | tokens | yes, its own | no |
| Antigravity | 1.6.5 | tokens | no | no |

All five ask your gate, take messages while they work, take your own tools and MCP servers, list their models, and go on with an
earlier session. Newer versions are accepted, and older ones [refused by default](docs/guide.md#versions).

`detect()` finds the agents on this machine, with their versions and whether each is signed in.

## What you can do

**Decide on every call.** The gate answers `allow`, `deny` or `defer`. It is required: to run an agent without one, write
`gate: 'ungated'`. [More](docs/guide.md#the-gate)

**Ask a person, and go on later.** With `defer` the run ends as `waiting_approval`, and your app can close. After a yes,
continue the session, even from another process. [More](docs/guide.md#ask-a-person-and-go-on-later)

**Say something while it works.** `run.send('Use the blue logo.')` reaches the agent at its next step, and you learn whether it
got there. [More](docs/guide.md#say-something-while-it-works)

**Give it your own tools.** They are functions in your app, and the gate is asked about them too.
[More](docs/guide.md#give-the-agent-your-own-tools)

**Give it an MCP server,** for one run. The server has the user's rights and is in no sandbox: your gate is all that stands before
it. [More](docs/guide.md#give-the-agent-an-mcp-server)

**Start clean.** The user's plugins, skills and MCP servers are not loaded, nor the project's `CLAUDE.md` or `AGENTS.md`, with some
exceptions, most of them in Muse and Antigravity. Put what the agent must know in `systemPrompt`. [More](docs/guide.md#what-the-agent-loads-by-itself)

**Choose the model and the account.** `models()` lists what the agent offers; `env` selects a second sign-in.
[Models](docs/guide.md#choose-a-model), [accounts](docs/guide.md#choose-the-account-and-what-the-agent-can-see)

**Stop it.** Abort the `signal` you gave, leave the loop, or set `maxToolCalls`. [More](docs/guide.md#stop-a-run)

**Follow it.** Events tell you what it says, does and uses; `onTrace` gives a record to log, with nothing the run was about.
[Events](docs/guide.md#events), [logging](docs/guide.md#name-your-app-and-log-its-runs)

**Set what Codex's commands can reach.** By default they have no network, and write only in the project and the temporary folders.
`sandbox` opens what the work needs, and `readOnly` lets the agent change nothing. [Sandbox](docs/guide.md#open-codexs-sandbox),
[read-only](docs/guide.md#let-codex-read-and-change-nothing)

## Examples

Each runs in a clone, on your own account. For the first two, add `-- codex` to pick an agent.

- `npm run example`: one small task, and what your app would see. [Code](examples/run.ts)
- `npm run example:approve`: pauses for your yes or no, then goes on. [Code](examples/approve.ts)
- `npm run example:failover`: gives the prompt to the next agent when one cannot do it. `-- codex claude-code` sets
  the order. [Code](examples/failover.ts)

## More

- [The guide](docs/guide.md): the features, with their limits.
- [The design](docs/spec.md): how each agent is driven, what was checked, and what each vendor's terms allow.

## Work on yoke

- `npm run check`: the typecheck, the tests and the build. No agent is needed.
- `npm run test:live`: the same scenarios against the real agents, on your own sign-ins, with a few short turns. OpenCode runs
  `deepseek/deepseek-flash`, or the model in `YOKE_OPENCODE_MODEL`, which costs a few cents.

## License

Apache-2.0. See [LICENSE](LICENSE).
