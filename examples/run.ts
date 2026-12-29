/**
 * Runs an agent of this machine once, on a small task in a temporary folder, and shows what the app sees.
 *
 *   npm run example                      the first agent that is signed in
 *   npm run example -- codex             that one: claude-code, codex, opencode, muse or antigravity
 *   npm run example -- opencode <model>  with that model; left out, the agent's own choice
 *
 * It is a short turn on your own account. It needs Node 22.18 or later, which runs TypeScript as it is.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detect, runner, type AppTool, type GateDecision, type ToolCall } from '@amenophis1er/yoke';

const [wanted, model] = process.argv.slice(2);

// 1. Which agents are here?
const found = await detect();
console.log('Agents on this machine:');
for (const { id, version, versionIs, signedIn } of found) console.log(`  ${id} ${version} (${versionIs}${signedIn ? '' : ', not signed in'})`);
const agent = found.find(({ id, signedIn }) => (wanted ? id === wanted : signedIn));
if (!agent) {
  console.error(wanted ? `\n${wanted} was not found.` : '\nNone that is signed in.');
  process.exit(1);
}

// 2. A tool of the app's own. It runs here, in this program.
const getPrice: AppTool = {
  name: 'get_price',
  description: 'The price of one product.',
  inputSchema: { type: 'object', properties: { product: { type: 'string' } }, required: ['product'] },
  run: ({ product }) => `One ${String(product)} costs $12.40`,
};

// 3. The policy: the app's tool and one command, nothing else. The agent is told why, and can try again.
const COMMAND = 'cat order.txt';
function gate(call: ToolCall): GateDecision {
  const allowed = call.source === 'app' || call.input.command === COMMAND;
  console.log(`  gate       ${allowed ? 'allowed' : 'refused'} ${call.tool}`);
  return allowed ? { decision: 'allow' } : { decision: 'deny', reason: `Only get_price and the exact shell command \`${COMMAND}\` are allowed here.` };
}

// 4. The run. Ctrl-C stops the agent.
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
const cwd = await mkdtemp(join(tmpdir(), 'yoke-example-'));
try {
  await writeFile(join(cwd, 'order.txt'), '3 blue mugs\n');
  console.log(`\nRunning ${agent.id} in ${cwd}\n`);
  const run = runner(agent.id, { path: agent.path }).run({
    prompt: `Run the shell command \`${COMMAND}\`, look up the price of one with get_price, and tell me the total in one sentence.`,
    cwd, model, gate, tools: [getPrice], signal: stop.signal,
  });
  for await (const event of run) {
    if (event.type === 'text') process.stdout.write(event.text);
    else if (event.type === 'session') console.log(`  session    ${event.id}`);
    else if (event.type === 'tool_call') console.log(`  tool_call  ${event.name} ${JSON.stringify(event.input)}`);
    else if (event.type === 'tool_result') console.log(`  result     ${event.text.trim()}\n`);
    else if (event.type === 'log') console.log(`  log        ${event.text}`);
    else if (event.type === 'done') {
      console.log(`\n\n  done       ${event.status}${event.error ? `: ${event.error}` : ''}`);
      console.log(`  usage      ${JSON.stringify(event.usage ?? 'not reported')}`);
      if (event.status !== 'success') process.exitCode = 1;
    }
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}
