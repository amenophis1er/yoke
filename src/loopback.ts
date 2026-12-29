import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** How long an answer may take before the caller is told that it is still coming, and how often after that. */
const STILL_MS = 15_000;
const MAX_BODY = 10 * 1024 * 1024;

export interface Loopback {
  url: string;
  /** goes in the Authorization header, as a bearer token */
  token: string;
  close(): Promise<void>;
}

/**
 * A server only this machine can reach, and only with its random token, for the length of one run. `answer` gets the
 * body of each POST and a signal that aborts when the caller has gone; undefined answers with an empty 202.
 */
export async function serveLoopback(answer: (body: unknown, gone: AbortSignal) => Promise<{ status?: number; body: unknown } | undefined>): Promise<Loopback> {
  const token = randomBytes(32).toString('hex');
  const expected = digest(`Bearer ${token}`);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return void res.writeHead(401).end();
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
    const text = await read(req);
    if (text === undefined) return void res.writeHead(413).end();
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = undefined; }
    // Agents drop a connection that stays silent for some minutes, and a person can take longer to approve a call. One
    // that accepts a stream gets a comment from time to time.
    const streams = /text\/event-stream/.test(req.headers.accept ?? '');
    const still = streams ? setInterval(() => {
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': still waiting\n\n');
    }, STILL_MS) : undefined;
    still?.unref();
    res.once('close', () => clearInterval(still)); // also when what answers never does
    let out: Awaited<ReturnType<typeof answer>>;
    try { out = await answer(body, gone.signal); } finally { clearInterval(still); }
    if (res.headersSent) return void res.end(out && `event: message\ndata: ${JSON.stringify(out.body)}\n\n`);
    if (!out) return void res.writeHead(202).end();
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(out.body));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    token,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const digest = (text: string) => createHash('sha256').update(text).digest();

/**
 * The body, or undefined when it is too large. It is read to its end even then, keeping none of it: a client still
 * sending would lose an answer given earlier.
 */
async function read(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
    else chunks.length = 0;
  }
  return size > MAX_BODY ? undefined : Buffer.concat(chunks).toString('utf8');
}
