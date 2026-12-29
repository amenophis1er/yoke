/**
 * An agent that pauses for a person: it wants to write a file, you say yes or no, and it goes on in the same session.
 *
 *   npm run example:approve                      the first agent that is signed in
 *   npm run example:approve -- codex             that one: claude-code, codex, opencode, muse or antigravity
 *   npm run example:approve -- opencode <model>  with that model; left out, the agent's own choice
 *
 * It is two or more short turns on your own account. It needs Node 22.18 or later, which runs TypeScript as it is.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { approvedOnce, detect, runner, sameCall, type DoneEvent, type Gate, type ToolCall } from '@amenophis1er/yoke';

const [wanted, model] = process.argv.slice(2);
const agent = (await detect()).find(({ id, signedIn }) => (wanted ? id === wanted : signedIn));
if (!agent) {
  console.error(wanted ? `${wanted} was not found.` : 'No agent that is signed in was found.');
  process.exit(1);
}
const { id, path } = agent;

const stop = new AbortController(); // Ctrl-C
process.once('SIGINT', () => stop.abort());
const cwd = await mkdtemp(join(tmpdir(), 'yoke-example-'));

/** One run, from its prompt to its done event. */
async function turn(prompt: string, gate: Gate, session?: string): Promise<{ session?: string; done?: DoneEvent }> {
  let done: DoneEvent | undefined;
  for await (const event of runner(id, { path }).run({ prompt, cwd, model, gate, session, signal: stop.signal })) {
    if (event.type === 'session') { session = event.id; console.log(`  session    ${event.id}`); }
    else if (event.type === 'text') console.log(event.text);
    else if (event.type === 'tool_call') console.log(`  tool_call  ${event.name} ${JSON.stringify(event.input)}`);
    else if (event.type === 'log') console.log(`  log        ${event.text}`);
    else if (event.type === 'done') { done = event; console.log(`  done       ${event.status}${event.error ? `: ${event.error}` : ''}\n`); }
  }
  return { session, done };
}

async function askPerson(call: ToolCall): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.once('SIGINT', () => stop.abort());
  try {
    const answer = await terminal.question(`${id} wants to use ${call.tool}:\n  ${JSON.stringify(call.input)}\nAllow it? [y/N] `, { signal: stop.signal });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

try {
  console.log(`Running ${id} in ${cwd}\n`);

  // Every call waits for a person. A real app would allow the harmless ones at once.
  let { session, done } = await turn('Run the shell command `echo "3 blue mugs" > order.txt`, then say in one sentence what you did.', () => ({ decision: 'defer' }));

  while (done?.status === 'waiting_approval' && done.deferred) {
    // Nothing runs while the person thinks. The session and the call are plain JSON: an app can store them, close, and go
    // on from another process.
    const stored = JSON.stringify({ session, call: done.deferred });
    const saved = JSON.parse(stored) as { session: string; call: ToolCall };

    const yes = await askPerson(saved.call);
    console.log();
    const approved = approvedOnce(saved.call);
    ({ session, done } = await turn(
      yes ? 'The person approved it. Make that same call again now, then go on.' : 'The person said no. Do not do it another way: say in one sentence that it was not done.',
      (call) => {
        if (yes && approved(call)) return { decision: 'allow' }; // that exact call, once
        if (!yes && sameCall(saved.call, call)) return { decision: 'deny', reason: 'The person said no.' };
        return { decision: 'defer' }; // anything else is a new question
      },
      saved.session,
    ));
  }

  const file = join(cwd, 'order.txt');
  console.log(existsSync(file) ? `order.txt was written: ${readFileSync(file, 'utf8').trim()}` : 'order.txt was not written.');
  if (done?.status !== 'success') process.exitCode = 1;
} catch (error) {
  if (!stop.signal.aborted) throw error;
  console.log('\nStopped.');
  process.exitCode = 1;
} finally {
  await rm(cwd, { recursive: true, force: true });
}
