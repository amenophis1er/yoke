import { atLeast } from './find.js';
import type { AgentId, Capabilities, Detected } from './types.js';

/** The versions yoke was tested with, and the oldest whose gate it trusts. The README's table says the same. */
export const TESTED: Record<AgentId, string> = { 'claude-code': '2.1.358', codex: '0.180.0', opencode: '2.5.1', muse: '1.5.5', antigravity: '1.6.5' };

/** Whether the gate of this version can be relied on: it was tested, or is newer. */
export const reliable = (id: AgentId, version: string): boolean => atLeast(version, TESTED[id]);

/** An agent as detect() gives it. */
export function detected(id: AgentId, path: string, version: string, signedIn: boolean, can: Capabilities): Detected {
  const testedVersion = TESTED[id];
  const fine = reliable(id, version);
  // 0.180.0-alpha.1 came before 0.180.0; what follows a + is only the build.
  const same = version.split(/[-+]/)[0] === testedVersion;
  const versionIs = same ? (/^[^+]*-/.test(version) ? 'older' : 'tested') : fine ? 'newer' : 'older';
  return { id, path, version, testedVersion, versionIs, signedIn, can: { ...can, gate: fine ? 'every-call' : 'partial' } };
}
