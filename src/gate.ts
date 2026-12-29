import { performance } from 'node:perf_hooks';
import type { Gate, GateCounts, ToolCall } from './types.js';

/**
 * What an adapter does with a call: let it run, or refuse it and tell the agent why. The kind is for agents that tell a
 * refusal, after which they go on, from an end of the turn.
 */
export type Verdict = { allow: true } | { allow: false; kind: 'denied' | 'paused' | 'ended'; reason: string };

const PAUSED = 'Not an error: this needs a person\'s approval, and they have been asked. Stop here and make no other call. '
  + 'You will be resumed when they decide.';
const PAUSE: Verdict = { allow: false, kind: 'paused', reason: PAUSED };
export const ENDED: Verdict = { allow: false, kind: 'ended', reason: 'The run is over. Make no other call.' };
const LIMITED: Verdict = { allow: false, kind: 'ended', reason: 'This run has reached the number of calls it may make. Stop here and make no other call.' };
const FAILED: Verdict = { allow: false, kind: 'denied', reason: 'This call could not be checked, so it was refused.' };

/**
 * The app's gate as adapters use it. Calls are asked about one at a time, so once one is deferred no other reaches the
 * app or runs. Anything unclear is a refusal: a gate that throws, an answer that is not one, a run that is over.
 */
export class RunGate {
  #deferred: ToolCall | undefined;
  #limited = false;
  readonly counts: GateCounts = { asked: 0, allowed: 0, denied: 0, deferred: 0, failed: 0, waitedMs: 0 };
  #last: Promise<unknown> = Promise.resolve();

  private readonly gate: Gate | 'ungated';
  private readonly signal: AbortSignal;
  readonly #closed = new AbortController();
  private readonly on: { defer(): void; log(text: string): void };

  constructor(gate: Gate | 'ungated', signal: AbortSignal, on: { defer(): void; log(text: string): void }) {
    this.gate = gate;
    this.signal = AbortSignal.any([signal, this.#closed.signal]);
    this.on = on;
  }

  get deferred(): ToolCall | undefined { return this.#deferred; }

  /** Set once the agent has made more calls than it may: from then on none runs. */
  get limited(): boolean { return this.#limited; }
  limit(): void { this.#limited = true; }

  /** The turn is over: a question still open is dropped, and its call refused, whatever the app answers. */
  close(): void { this.#closed.abort(); }

  ask(call: ToolCall): Promise<Verdict> {
    const verdict = this.#last.then(() => this.#ask(call));
    this.#last = verdict;
    return verdict;
  }

  /** Never rejects. */
  async #ask(call: ToolCall): Promise<Verdict> {
    if (this.#deferred) return PAUSE;
    if (this.signal.aborted) return ENDED;
    if (this.#limited) return LIMITED;
    if (this.gate === 'ungated') return { allow: true };
    // An app that reads the run's events gets the call's own first, and can show it before it is asked.
    await new Promise((resolve) => setImmediate(resolve));
    if (this.signal.aborted) return ENDED;
    let asked: ToolCall;
    let answer: unknown;
    const at = performance.now();
    this.counts.asked++;
    try {
      // A copy: the app cannot change the call that runs, nor the one that is stored.
      asked = structuredClone(call);
      const gate = this.gate;
      answer = await untilAborted(Promise.resolve(gate(structuredClone(call), { signal: this.signal })), this.signal);
    } catch (error) {
      if (this.signal.aborted) return ENDED;
      this.counts.failed++;
      this.on.log(`the gate failed on ${call.tool}, so the call was refused: ${message(error)}`);
      return FAILED;
    } finally {
      this.counts.waitedMs += performance.now() - at;
    }
    if (this.signal.aborted) return ENDED;
    const { decision, reason } = (answer ?? {}) as { decision?: unknown; reason?: unknown };
    if (decision === 'allow') {
      this.counts.allowed++;
      // Another call reached it while the app decided on this one. A pause still counts: a person may have been asked.
      return this.#limited ? LIMITED : { allow: true };
    }
    if (decision === 'deny') {
      this.counts.denied++;
      return { allow: false, kind: 'denied', reason: typeof reason === 'string' && reason ? reason : 'This call was refused.' };
    }
    if (decision === 'defer') {
      this.counts.deferred++;
      this.#deferred = asked;
      this.on.defer();
      return PAUSE;
    }
    this.counts.failed++;
    this.on.log(`the gate gave no decision on ${call.tool}, so the call was refused`);
    return FAILED;
  }
}

/**
 * Whether two calls are the same one: same session, same tool, same input, whatever the order of its keys. The ids
 * differ, because the agent makes the call again.
 */
export function sameCall(a: ToolCall, b: ToolCall): boolean {
  return a.session === b.session && a.source === b.source && a.tool === b.tool && canonical(a.input) === canonical(b.input);
}

/**
 * For the gate of the run that follows an approval: true for the call that was approved, the first time it is made, and
 * false for anything else.
 */
export function approvedOnce(approved: ToolCall): (call: ToolCall) => boolean {
  let used = false;
  return (call) => {
    if (used || !sameCall(approved, call)) return false;
    used = true;
    return true;
  };
}

/** JSON with sorted keys, so that a call compares equal to itself after being stored. */
export function canonical(value: unknown): string {
  const write = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(write).join(',')}]`;
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    const object = v as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${write(object[key])}`).join(',')}}`;
  };
  return write(JSON.parse(JSON.stringify(value)));
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Settles with the promise, or rejects as soon as the signal aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('aborted'));
    if (signal.aborted) { promise.catch(() => {}); return abort(); }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
