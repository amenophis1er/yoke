import { defineConfig } from 'vitest/config';

// Against the real agents, on your own sign-ins. Four at once in a file: with more, OpenAI answers 429, and Codex waits a
// minute before it tries again, which passes for a hang.
export default defineConfig({ test: { environment: 'node', include: ['test/live/**/*.test.ts'], sequence: { concurrent: true }, maxConcurrency: 4 } });
