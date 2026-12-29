import { antigravity, detectAntigravity } from './antigravity.js';
import { claudeCode, detectClaudeCode } from './claude-code.js';
import { codex, detectCodex } from './codex.js';
import { detectMuse, muse } from './muse.js';
import { detectOpenCode, openCode } from './opencode.js';
import { YokeError, type AgentEnv, type AgentId, type AppInfo, type Detected, type Runner, type RunnerOptions } from './types.js';

export { approvedOnce, sameCall } from './gate.js';
export * from './types.js';

/** The agents installed on this machine. `env`: as in the runner's options, to ask about the sign-in of another account. */
export async function detect(options: { env?: AgentEnv } = {}): Promise<Detected[]> {
  const env = variables(options.env);
  return (await Promise.all([detectClaudeCode(env), detectCodex(env), detectOpenCode(env), detectMuse(env), detectAntigravity(env)])).filter((found) => found !== undefined);
}

/** The runner of an agent. */
export function runner(id: AgentId, given: RunnerOptions = {}): Runner {
  const options = { ...given, app: checked(given.app), env: variables(given.env) }; // a copy: what was checked is what is used
  if (id === 'claude-code') return claudeCode(options);
  if (id === 'codex') return codex(options);
  if (id === 'opencode') return openCode(options);
  if (id === 'muse') return muse(options);
  if (id === 'antigravity') return antigravity(options);
  throw new YokeError('invalid_options', `no such agent: ${String(id)}`);
}

/** What is wrong is said without the value: it may be a key. */
function variables(given: AgentEnv | undefined): AgentEnv | undefined {
  if (given === undefined) return undefined;
  // A Map or null would else count as nothing changed, and the usual account be used.
  if (given === null || ![Object.prototype, null].includes(Object.getPrototypeOf(given))) throw new YokeError('invalid_options', 'env must be a plain object of names and values');
  const env = { ...given };
  for (const [name, value] of Object.entries(env)) {
    if (!/^[^=\0]+$/.test(name)) throw new YokeError('invalid_options', 'env: a name cannot be empty, nor have = in it');
    if (value !== undefined && (typeof value !== 'string' || value.includes('\0'))) throw new YokeError('invalid_options', `env.${name} must be text, or undefined to leave it out`);
  }
  return env;
}

/** The agent names itself with it in every request, and Codex's own version is read from that text: nothing in it may pass for one. */
function checked(given: AppInfo | undefined): AppInfo | undefined {
  if (given === undefined) return undefined;
  const { name, title, version } = { ...given }; // no more than these, when an app gives its whole package.json
  const app = { name, title, version };
  const wrong = (what: string) => new YokeError('invalid_options', `app.${what}`);
  if (typeof app.name !== 'string' || !/^[\w-]{1,64}$/.test(app.name)) throw wrong('name takes letters, digits, _ and -, up to 64');
  if (app.version !== undefined && (typeof app.version !== 'string' || !/^[\w.+-]{1,64}$/.test(app.version))) throw wrong('version takes letters, digits, and . _ + -, up to 64');
  if (app.title !== undefined && (typeof app.title !== 'string' || !/^[^\p{Cc}]{1,100}$/u.test(app.title))) throw wrong('title takes one line, up to 100 characters');
  return app;
}
