import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import type { DoneEvent, GateCounts, RunEvent, RunFailureKind, RunOptions, RunTrace, RunTraceEnd, RunTraceStart, Usage } from './types.js';

/** Shapes of well-known keys and tokens: a string holding one is left out wherever it turned up. */
const SECRET = /(?:^|[^A-Za-z0-9])(?:sk-|gsk_|AIza|eyJ|ghp_|github_pat_|xai-[A-Za-z0-9]{20}|csk-|r8_|hf_)/;
const shaped = (value: unknown, shape: RegExp): string | undefined => (typeof value === 'string' && shape.test(value) && !SECRET.test(value) ? value : undefined);
const ID = /^[\w.:-]{1,128}$/;
const VERSION = /^\d+\.\d+\.\d+[\w.+-]{0,40}$/;
/** A model's name, unless it reads as a file on someone's machine or an address. */
function modelName(value: unknown): string | undefined {
  const name = shaped(value, /^[A-Za-z0-9@][\w.:@/+~[\]-]{0,199}$/);
  return name && !/^[A-Za-z]:\/|:\/\/|(?:^|\/)\.\.?\/|\/.*\.gguf$/i.test(name) ? name : undefined;
}

export interface Exit { code: number | null; signal: string | null }

/** Watches one run and gives the app its records. It only observes: a run goes the same with it or without it. */
export class Recorder {
  readonly #sink: RunOptions['onTrace'];
  readonly #start = performance.now();
  readonly #base: Omit<RunTraceStart, 'type'>;
  readonly #calls = new Set<string>();
  #session: string | undefined;
  #version: string | undefined;
  #model: string | undefined;
  #setupMs: number | undefined;
  #firstOutputMs: number | undefined;
  #exit: Exit | undefined;
  #closing = false;

  constructor(agent: string, o: RunOptions) {
    this.#sink = o.onTrace;
    this.#session = shaped(o.session, ID);
    this.#base = defined({
      v: 1 as const, id: randomBytes(16).toString('hex'),
      traceId: shaped(o.traceId, /^[\w.:-]{1,64}$/),
      agent, startedAt: Date.now(), resumed: o.session !== undefined, session: this.#session, requestedModel: modelName(o.model),
    });
  }

  started(): void { this.#give(() => ({ type: 'start', ...this.#base })); }

  /** What the agent says of itself, as it becomes known. */
  about({ version, model }: { version?: unknown; model?: unknown }): void {
    this.#version ??= shaped(version, VERSION);
    this.#model ??= modelName(model);
  }

  /** The session is open and its gate checked: the prompt is next. */
  ready(session: string): void {
    this.#session = shaped(session, ID);
    this.#setupMs = this.#elapsed();
  }

  saw(event: RunEvent): void {
    if (event.type === 'tool_call') this.#calls.add(event.id);
    if (event.type === 'tool_call' || event.type === 'text' || event.type === 'reasoning') this.#firstOutputMs ??= this.#elapsed();
  }

  /** The agent's program has ended. Not kept once yoke is the one ending it. */
  exited(exit: Exit): void { if (!this.#closing) this.#exit = exit; }
  closing(): void { this.#closing = true; }
  get exit(): Exit | undefined { return this.#exit; }

  ended(done: DoneEvent, how: { failure?: RunFailureKind; stoppedBy?: RunTraceEnd['stoppedBy']; gate?: GateCounts }): void {
    this.#give(() => {
      const ok = done.status === 'success' || done.status === 'waiting_approval';
      const usage = counts(done.usage);
      // Claude Code's program also ends by itself after a turn that went well: that says nothing.
      const exit = how.failure === 'exited' || how.failure === 'setup' ? this.#exit : undefined;
      return defined({
        type: 'end' as const, ...this.#base, session: this.#session,
        agentVersion: this.#version, model: this.#model,
        durationMs: this.#elapsed(), setupMs: this.#setupMs, firstOutputMs: this.#firstOutputMs,
        ok, status: done.status, stoppedBy: how.stoppedBy, limitedBy: done.limitedBy,
        toolCallCount: this.#calls.size, gate: how.gate,
        usage, usagePartial: usage && !ok ? true as const : undefined,
        exitCode: exit?.code ?? undefined, exitSignal: exit?.signal ?? undefined,
        failure: how.failure && { kind: how.failure },
      });
    });
  }

  #elapsed(): number { return Math.max(0, Math.round(performance.now() - this.#start)); }

  /** Neither what the app does with a record nor a fault in here reaches the run. */
  #give(record: () => RunTrace): void {
    const sink = this.#sink;
    if (!sink) return;
    try {
      // A rejection is caught too: unhandled, it would end the app.
      void Promise.resolve(sink(record()) as unknown).catch(() => {});
    } catch { /* a record never decides how a run goes */ }
  }
}

type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };
/** The object without its undefined fields: absent means unknown. */
function defined<T extends object>(fields: T): Defined<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Defined<T>;
}

const COUNTED = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const;
/** Adds up the parts that are known; unknown when none is, which is not zero. */
export function sum(...parts: unknown[]): number | undefined {
  const known = parts.filter((part) => Number.isFinite(part)) as number[];
  return known.length ? known.reduce((a, b) => a + b) : undefined;
}

/** The counts that are numbers, and nothing else an agent put beside them. */
function counts(usage: Usage | undefined): Usage | undefined {
  const known = COUNTED.filter((name) => Number.isFinite(usage?.[name])).map((name) => [name, usage![name]]);
  return known.length ? Object.fromEntries(known) as Usage : undefined;
}
