import type { McpServer } from './types.js';

/** How long a server has to start, and to do one thing. The first can include a download, by `npx`. */
export const START_SECONDS = 60;
export const CALL_SECONDS = 600;

/** Letters and digits, with single `-` between: `mcp__a__b` is then of one server only. */
export const SERVER_NAME = /^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/;

/**
 * The MCP servers the app gave. The agent has each under a name that says it is the app's, the same in every run: Claude Code
 * keeps the tools of an earlier run in its list when a session goes on, and the model would try those of a name that is gone.
 * The app and its gate are shown the name the app chose: an approval is compared on it.
 */
export class AppServers {
  /** by the name the agent has it under */
  readonly all: ReadonlyMap<string, { name: string; server: McpServer }>;
  private readonly before: (own: string) => string;

  /**
   * `openCode`: it calls a tool `<server>_<tool>`. The name of a server has no `_` in it, so the first one after ours ends it,
   * as long as its own `-` is kept.
   */
  constructor(given: Record<string, McpServer> = {}, openCode = false) {
    this.all = new Map(Object.entries(given).map(([name, server]) => [`yoke_app_${openCode ? name : name.replaceAll('-', '_')}`, { name, server }]));
    this.before = openCode ? (own) => `${own}_` : (own) => `mcp__${own}__`;
  }

  /** The values of their environment that can be keys: not the short ones, which other words hold too. */
  get secrets(): string[] {
    return [...this.all.values()].flatMap(({ server }) => Object.values(server.env ?? {})).filter((value) => value.length >= 8);
  }

  /** What the agent says of them, with the app's names. */
  plain(text: string): string {
    for (const [own, { name }] of [...this.all].sort(([a], [b]) => b.length - a.length)) text = text.replaceAll(own, name);
    return text;
  }

  /** Whether it is a tool of another server, such as the user's, with the name the app gave to one of its own. */
  taken(tool: string): boolean { return [...this.all.values()].some(({ name }) => tool.startsWith(`mcp__${name}__`)); }

  /** The call as the app is shown it. */
  shown(tool: string, input: Record<string, unknown>): { tool: string; input: Record<string, unknown> } {
    for (const [own, { name }] of this.all) {
      const prefix = this.before(own);
      if (tool.startsWith(prefix)) return { tool: `mcp__${name}__${tool.slice(prefix.length)}`, input };
    }
    // The agents' own tools that read what a server offers name it there.
    const named = typeof input.server === 'string' ? this.all.get(input.server) : undefined;
    return { tool, input: named ? { ...input, server: named.name } : input };
  }
}
