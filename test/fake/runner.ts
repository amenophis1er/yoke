import { fileURLToPath } from 'node:url';
import { startRpc } from '../../src/process.js';
import { createRunner, type RunContext } from '../../src/runner.js';
import type { Capabilities, GateLevel, RunEvent, Usage } from '../../src/types.js';

export const AGENT = fileURLToPath(new URL('./agent.mjs', import.meta.url));

export interface FakeOptions {
  home: string;
  /** a way to misbehave: see agent.mjs */
  quirk?: 'unasked' | 'crash' | 'fail' | 'slow-open' | 'stubborn';
  can?: Partial<Capabilities>;
  /** what the session turns out to have, when not what was declared */
  actual?: GateLevel;
}

export function fakeRunner({ home, quirk, can, actual }: FakeOptions) {
  const declared: Capabilities = { gate: 'every-call', resume: true, hostTools: true, usage: 'tokens', send: false, readOnly: false, mcpServers: false, ...can };
  return createRunner({ models: async () => [],
    id: 'fake',
    can: declared,
    async open({ options, tools, ask, emit, cleanup, about, exited }: RunContext) {
      let end!: (params: Record<string, unknown>) => void;
      const ended = new Promise<Record<string, unknown>>((resolve) => { end = resolve; });
      const agent = startRpc(process.execPath, [AGENT], { cwd: options.cwd, env: { FAKE_HOME: home, FAKE_QUIRK: quirk ?? '' } }, {
        onRequest: (_method, p) => ask(p as { id: string; tool: string; input: Record<string, unknown> }),
        onNotify: (method, p) => (method === 'ended' ? end(p) : emit(p as Parameters<RunContext['emit']>[0])),
        onExit: exited,
        onLog: (text) => emit({ type: 'log', text }),
      });
      cleanup(agent.close);
      about({ version: '1.2.3', model: 'fake/model' });
      const { id } = await agent.call('open', { tools: tools && { url: tools.url, token: tools.token }, resume: options.session, prompt: options.systemPrompt });
      let usage: Usage | undefined;
      return {
        id: id as string,
        gate: actual ?? declared.gate,
        async start() {
          await agent.call('turn', { prompt: options.prompt });
          const { status, usage: reported, error } = await Promise.race([ended, agent.ended.then((e) => { throw e; })]);
          usage = reported as Usage | undefined;
          if (error) return { status: 'error' as const, error: error as string };
          return { status: status === 'completed' ? 'success' as const : 'stopped' as const };
        },
        used: () => usage,
        stop: async () => { await agent.call('interrupt'); },
      };
    },
  });
}
