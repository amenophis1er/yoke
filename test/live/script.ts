// A model that is a script, for the real agents: no account, no tokens. It speaks as OpenAI's and as Anthropic's.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { runner, type AgentEnv, type Runner } from '../../src/index.js';
import { folder } from '../scenarios.js';

/** What the model does when asked: say something, or call a tool, after a while. `hang`: never. `fail`: an error. `limit`: the account's, as OpenAI says it. */
export interface Step { say?: string; tool?: string; input?: object; wait?: number; hang?: true; fail?: true; limit?: true }
/** What it was asked: the whole conversation, as text, and the names of its tools. */
export interface Asked { n: number; said: string; tools: string[] }
export type Script = (asked: Asked) => Step;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type Scripted = 'claude-code' | 'codex' | 'opencode' | 'muse';
/** The shell command as each agent's own tool takes it. */
export const shell = (id: Scripted, command: string): Step => ({
  codex: { tool: 'exec_command', input: { cmd: command, yield_time_ms: 30_000 } }, 'claude-code': { tool: 'Bash', input: { command, description: 'x' } },
  opencode: { tool: 'shell', input: { command } }, muse: { tool: 'muse__bash', input: { command } },
})[id];

/** The real agent with a home of its own, asking the script. */
export async function scripted(id: Scripted, script: Script): Promise<{ make: () => Runner; asked: Asked[]; home: string; env: AgentEnv; close: () => void }> {
  const asked: Asked[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', async () => {
      const path = req.url!.split('?')[0]!;
      const json = body && /\/(responses|messages)$/.test(path) ? JSON.parse(body) as { input?: unknown; messages?: unknown; tools?: { name?: string; type: string; tools?: { name: string }[] }[]; model?: string } : undefined;
      if (!json) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      const tools = (json.tools ?? []).flatMap((t) => (t.tools ? t.tools.map((of) => `${t.name}__${of.name}`) : [t.name ?? t.type]));
      // Claude Code also asks for small things of its own, without the tools, and Muse has its observers.
      const own = tools.some((name) => name !== 'muse__submit_reminder_decision'); const at = { n: asked.length, said: JSON.stringify(json.input ?? json.messages), tools };
      if (own) asked.push(at);
      const step = own ? script(at) : { say: 'x' };
      if (step.limit) return void res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":{"type":"usage_limit_reached","message":"no more","plan_type":"plus","resets_in_seconds":3600}}');
      if (step.fail && step.wait) await pause(step.wait);
      if (step.fail) return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"invalid_request_error","message":"broken"}}');
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      if (step.wait) await pause(step.wait);
      if (!step.hang) (json.input ? openai : anthropic)(res, step, `${Date.now()}${asked.length}`, json.model, id);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; const home = folder();
  const env = setups[id](url, home);
  return { make: () => runner(id, { env }), asked, home, env, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Each agent's own configuration in `home`, and what says that it is there. */
const setups: Record<Scripted, (url: string, home: string) => AgentEnv> = {
  codex(url, home) {
    writeFileSync(join(home, 'config.toml'), `model = "gpt-5.2"\nmodel_provider = "script"\n[model_providers.script]\nname = "script"\nbase_url = "${url}/v1"\nwire_api = "responses"\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
    return { CODEX_HOME: home };
  },
  'claude-code': (url, home) => ({ CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'none', ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
  opencode(url, home) {
    // The model too: without one OpenCode takes a free one of its own, and that is not on this machine.
    writeFileSync(join(home, 'opencode.json'), JSON.stringify({ model: 'script/script', providers: { script: { package: '@opencode/ai/providers/anthropic-compatible', settings: { baseURL: `${url}/v1`, apiKey: 'none' }, models: { script: {} } } } }));
    return { OPENCODE_CONFIG_DIR: home, ...folders(home) };
  },
  muse(url, home) {
    mkdirSync(join(home, 'config/muse'), { recursive: true });
    writeFileSync(join(home, 'config/muse/settings.json'), JSON.stringify({ schema_version: 1, provider: 'meta', model: 'script', endpoint_transport: { base_url: `${url}/v1`, auth: 'bearer' } }));
    return { META_API_KEY: 'made-up', ...folders(home) };
  },
};
const folders = (home: string): AgentEnv => ({ XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache') });

const sender = (res: ServerResponse) => (type: string, more: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);

function openai(res: ServerResponse, { say = 'done', tool, input }: Step, id: string, model?: string, agent?: Scripted) {
  let sequence_number = 0; const write = sender(res); const send = (type: string, more: object) => write(type, { sequence_number: sequence_number++, ...more });
  // A tool of an MCP server is in a namespace of its own, and so are Muse's own, which has it in the name.
  const [, namespace, name] = /^(mcp__.+?|muse)__(.+)$/.exec(tool ?? '') ?? [];
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
  const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model, status: 'in_progress', output: [] as object[] };
  const at = { output_index: 0, item_id: `${tool ? 'f' : 'm'}${id}` }; const part = { type: 'output_text', text: say, annotations: [] }; const text = JSON.stringify(input);
  const item = tool ? { type: 'function_call', id: at.item_id, call_id: `c${id}`, ...(agent === 'muse' ? { name: `${namespace}.${name}` } : { name: name ?? tool, ...(namespace && { namespace }) }), arguments: text, status: 'completed' } : { type: 'message', id: at.item_id, role: 'assistant', content: [part], status: 'completed' };
  send('response.created', { response });
  send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...(tool ? { arguments: '' } : { content: [] }) } });
  if (tool) { send('response.function_call_arguments.delta', { ...at, delta: text }); send('response.function_call_arguments.done', { ...at, arguments: text }); } else {
    const of = { ...at, content_index: 0 };
    send('response.content_part.added', { ...of, part: { ...part, text: '' } }); send('response.output_text.delta', { ...of, delta: say });
    send('response.output_text.done', { ...of, text: say }); send('response.content_part.done', { ...of, part });
  }
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { ...response, status: 'completed', output: [item], usage } });
  res.end();
}

function anthropic(res: ServerResponse, { say = 'done', tool, input }: Step, id: string, model?: string) {
  const send = sender(res);
  send('message_start', { message: { id: `msg_${id}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: `toolu_${id}`, name: tool, input: {} } : { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: say } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}
