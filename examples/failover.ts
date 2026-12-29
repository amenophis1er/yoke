/**
 * Gives a prompt to the first agent, and to the next one when that one cannot do it: not here, not signed in, no allowance
 * left, or a model it does not have.
 *
 *   npm run example:failover                                  the agents of this machine, in order
 *   npm run example:failover -- codex:no-such-model claude-code   these; the first fails, so you see it move on
 *
 * Each is an agent (claude-code, codex, opencode, muse or antigravity), and a model after `:` if you want one. It is one short turn on your
 * own account. It needs Node 22.18 or later, which runs TypeScript as it is.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detect, runner, YokeError, type AgentId, type DoneEvent, type Gate, type RunOptions, type ToolCall } from '@amenophis1er/yoke';

interface Candidate { id: AgentId; model?: string }
interface Attempt extends Candidate {
  status: DoneEvent['status'] | 'refused';
  why?: string;
  /** It had tried to use a tool: files may have changed. */
  acted: boolean;
  /** To go on with it, such as after an approval: its session, and the call that waits. */
  session?: string;
  deferred?: ToolCall;
}

/**
 * Copy this one. It moves on only while the agent has not tried to use a tool: after that, files may have changed, and the next
 * agent would start on top of a half-done job. What to do then is for your app to say: the last attempt has what it needs. That works because yoke asks about
 * every call, so the options that would weaken it are left out here.
 */
async function failover(candidates: Candidate[], options: Omit<RunOptions, 'gate' | 'acceptGate' | 'userSetup' | 'model' | 'session'> & { gate: Gate }): Promise<{ winner?: Candidate; text: string; attempts: Attempt[] }> {
  const attempts: Attempt[] = [];
  for (const candidate of candidates) {
    let text = '';
    let acted = false;
    let session: string | undefined;
    let done: DoneEvent | undefined;
    const gate: Gate = (call, context) => { acted = true; return options.gate(call, context); };
    try {
      for await (const event of runner(candidate.id).run({ ...options, model: candidate.model, gate })) {
        if (event.type === 'text') text += event.text;
        else if (event.type === 'tool_call') acted = true;
        else if (event.type === 'session') session = event.id;
        else if (event.type === 'log') console.error(`  ${candidate.id}: ${event.text}`); // your app's own log
        else if (event.type === 'done') done = event;
      }
    } catch (error) {
      if (!(error instanceof YokeError) || error.code === 'invalid_options') throw error; // a mistake in the options is the app's
      attempts.push({ ...candidate, status: 'refused', why: error.message, acted: false }); // before it started, such as a version too old for the gate
      continue;
    }
    if (!done) throw new Error('A run always ends with done');
    attempts.push({ ...candidate, status: done.status, why: done.error, acted, session, deferred: done.deferred });
    if (done.status === 'success') return { winner: candidate, text, attempts };
    if (acted || (done.status !== 'error' && done.status !== 'limit')) break; // begun, stopped, or waiting for a person
  }
  return { text: '', attempts };
}

const given = process.argv.slice(2).map((one): Candidate => {
  const [id, ...model] = one.split(':'); // a model's own name can hold a `:`
  return { id: id as AgentId, model: model.join(':') || undefined };
});
const candidates = given.length ? given : (await detect()).map(({ id }): Candidate => ({ id }));

const stop = new AbortController(); // Ctrl-C
process.once('SIGINT', () => stop.abort());
const cwd = await mkdtemp(join(tmpdir(), 'yoke-example-'));
try {
  const { winner, text, attempts } = await failover(candidates, {
    prompt: 'Is this ticket about billing, a bug or something else? Answer with one word, and use no tools. Ticket: "I was charged twice in May."',
    cwd, signal: stop.signal, gate: () => ({ decision: 'deny', reason: 'Answer without tools.' }),
  });
  for (const { id, model, status, why } of attempts) console.log(`  ${id}${model ? ` (${model})` : ''}: ${status}${why ? `, ${why}` : ''}`);
  console.log(winner ? `\n${winner.id} answered: ${text.trim()}` : '\nNo answer.');
  if (!winner) process.exitCode = 1;
} finally {
  await rm(cwd, { recursive: true, force: true });
}
