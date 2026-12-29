# Changelog

All notable changes to this package. It follows [semantic versioning](https://semver.org);
while on 0.x, a breaking change bumps the minor version.

## 0.1.2

- **Antigravity is the fifth agent**: Google's `agy`, 1.6.5 or later, as `runner('antigravity')`. It does what the others do: the gate on
  every call, your own tools and MCP servers, messages while it works, sessions that go on, models. Tried on macOS only.
  - Its browser is refused, and a call to one of your tools or servers has 3 minutes.
  - It always starts the MCP servers, hooks and plugins the user has set up in it. A project that has its own is refused, unless
    you pass `acceptGate: 'partial'`.
- `AgentId` has a new value, `'antigravity'`, and `detect()` can give it: check a `switch` that must cover them all.

## 0.1.1

- **`run.send()` works in OpenCode too**, so in all four agents. One that OpenCode has, but the model has not read when the
  run ends, stays in the session, and the model gets it with the next prompt: `unseen` says so with `inSession: true`.

## 0.1.0

The first release.

- **One import for four agents**: Claude Code, Codex, OpenCode and Muse, as installed on the machine and signed in by the
  user, on macOS and Linux. `detect()` finds them; `runner(id).run()` runs one, and gives the same events for each.
- **A gate on every tool call**: your function answers `allow`, `deny` or `defer`. A deferred call ends the run, which goes on
  in the same session once a person has decided, from another process too.
- **What your app gives the agent**: its own tools, MCP servers for one run, a system prompt, a model (`models()` lists them),
  and an environment, for a second account.
- **Messages while it works**: `run.send()`, in all but OpenCode.
- **Limits**: an abort signal, `maxToolCalls`, and `usage` events as the run goes on, for a budget.
- **Codex's sandbox**: closed by default, opened with `sandbox`, or held to reading with `readOnly`.
- **`onTrace`**: a record of each run to log or chart, without prompts, answers or tool names.
- No runtime dependencies. Claude Code needs `@anthropic-ai/claude-agent-sdk` in the app.
