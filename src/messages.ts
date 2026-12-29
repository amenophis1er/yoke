import { randomUUID } from 'node:crypto';
import { YokeError, type UnseenMessage } from './types.js';

export interface Message { id: string; text: string }

/**
 * What the app says to the agent during a run. Each message taken is told of once: it was seen, or it is in what is left
 * at the end.
 */
export class Messages {
  /** in the session: the agent has written it there, and has said nothing since */
  readonly #unseen = new Map<string, { inSession: boolean }>();
  #held: Message[] = [];
  #deliver: ((message: Message) => void) | undefined;
  #closed = false;
  /** told when the model has answered after one */
  seen: (id: string) => void = () => {};

  /** Its id, or undefined when the run is over or about to be. */
  send(text: string): string | undefined {
    if (typeof text !== 'string' || !text.trim()) throw new YokeError('invalid_options', 'a message must be text, and not empty');
    if (this.#closed) return undefined;
    const message = { id: randomUUID(), text };
    this.#unseen.set(message.id, { inSession: false });
    if (this.#deliver) this.#deliver(message); else this.#held.push(message);
    return message.id;
  }

  /** The agent has its prompt: what was sent before goes first. */
  deliver(to: (message: Message) => void): void {
    if (this.#closed) return;
    this.#deliver = to;
    for (const message of this.#held.splice(0)) to(message);
  }

  /** Whether one is on its way: the agent has not said that it is in the session. */
  get waiting(): boolean { return [...this.#unseen.values()].some((m) => !m.inSession); }

  /** The agent has put it in the session, or taken it out again. */
  saved(id: unknown, yes = true): void {
    const message = this.#unseen.get(id as string);
    if (message) message.inSession = yes;
  }

  /** The model has answered: it had all that was in the session, or only `these` when the agent says which. */
  answered(these?: unknown[]): void {
    for (const [id, { inSession }] of this.#unseen) {
      if (!inSession && !these || these && !these.includes(id)) continue;
      this.#unseen.delete(id);
      this.seen(id);
    }
  }

  /** From here on none is taken. */
  close(): void { this.#closed = true; this.#held = []; }
  get closed(): boolean { return this.#closed; }

  get left(): UnseenMessage[] { return [...this.#unseen].map(([id, { inSession }]) => ({ id, inSession })); }
}
