/**
 * The plugin yoke gives OpenCode for one run: OpenCode calls it before every tool call, also those of its subagents and
 * of its scripts. It is text, written to a temporary folder, so that it survives an app being bundled. What it is for this
 * run is in a file beside it, `options.json`: OpenCode keeps what it has compiled, and a key would stay there for good.
 * http and not fetch, which gives up after 5 minutes; a person can take longer.
 */
export const PLUGIN = String.raw`import { readFileSync } from 'node:fs';
import http from 'node:http';
const O = JSON.parse(readFileSync(new URL('./options.json', import.meta.url), 'utf8'));
for (const name of O.env) delete process.env[name]; // OpenCode has read them; the commands it runs need not

const tell = (body) => new Promise((resolve, reject) => {
  const request = http.request(O.url, { method: 'POST', headers: { authorization: 'Bearer ' + O.token } }, (response) => {
    let text = '';
    response.setEncoding('utf8').on('data', (part) => { text += part; }).on('error', reject)
      .on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch (error) { reject(error); } });
  });
  request.on('error', reject);
  request.end(JSON.stringify(body));
});
const quietly = (body) => tell(body).catch(() => {});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  id: 'yoke',
  async setup(ctx) {
    const allowed = new Set();
    const cwd = ctx.location.directory;

    await ctx.tool.hook('execute.before', async (e) => {
      if (!e.agent.startsWith(O.agent)) throw new Error('This agent is not one of yoke\'s, so the call was refused.');
      const input = e.input;
      // It may know an agent by the name OpenCode gives it. What the gate is shown is that name.
      if (e.tool === 'subagent' && typeof input?.agent === 'string') {
        const agent = input.agent.startsWith(O.agent) ? input.agent.slice(O.agent.length) : input.agent;
        e.input = { ...input, agent };
      }
      let answer;
      try { answer = await tell({ type: 'call', session: e.sessionID, id: e.id, tool: e.tool, input: e.input, cwd }); } catch {}
      if (answer?.allow !== true) throw new Error(answer?.reason ?? 'This call could not be checked, so it was refused.');
      allowed.add(e.sessionID + ':' + e.id);
      if (e.tool === 'subagent') e.input = { ...e.input, agent: O.agent + e.input.agent };
    });
    await ctx.tool.hook('execute.after', (e) => {
      // What goes on in the background: a command or a script that takes longer than its time, an image or a video.
      const going = (e.tool === 'shell' && e.result?.output?.shellID) || e.result?.metadata?.jobID; // there only while it runs
      if (going && !told.has(going)) work.add(going);
      return quietly({
        type: 'result', session: e.sessionID, id: e.id, tool: e.tool, isError: e.status === 'error',
        input: e.tool === 'subagent' && e.input?.agent ? { ...e.input, agent: e.input.agent.slice(O.agent.length) } : e.input,
        text: e.status === 'error' ? e.error.message : [e.result.content ?? []].flat().map((c) => (typeof c === 'string' ? c : c.text ?? '[' + (c.mime?.startsWith('image/') ? 'image' : c.type) + ']')).join('\n'),
      });
    });
    // OpenCode's own rules can only refuse. The gate has answered for the call: nobody is asked again.
    await ctx.permission.hook('evaluate', (e) => {
      const known = allowed.has(e.sessionID + ':' + e.source?.id);
      e.effect = known ? 'allow' : 'deny';
      if (!known) e.message = 'This could not be checked, so it was refused.';
    });

    await ctx.tool.transform((tools) => { for (const name of ['question', 'cd', 'opencode_session_move']) tools.remove(name); });
    await ctx.mcp.transform((servers) => {
      for (const [name] of servers.list()) if (name.startsWith(O.server)) servers.remove(name);
      if (O.mcp) servers.set(O.server, {
        type: 'remote', url: O.mcp.url, headers: { Authorization: 'Bearer ' + O.mcp.token }, oauth: false, codemode: false,
        timeout: { execution: 7 * 24 * 3600 * 1000 },
      });
      for (const [name, server] of Object.entries(O.servers)) servers.set(name, server);
    });

    const missing = async () => {
      const tools = new Set((await ctx.tool.list()).map((tool) => tool.id));
      return [...O.mcp?.tools ?? [], ...theirs].filter((name) => !tools.has(name));
    };
    // The app's MCP servers: once each is there, with its tools. Otherwise the first that is not, and why.
    const theirs = []; // what they offer
    const started = async () => {
      const names = Object.keys(O.servers);
      for (let connected; names.length;) {
        const states = (await ctx.mcp.list()).data;
        const waited = names.map((name) => ({ name, status: states.find((server) => server.name === name)?.status })).filter(({ status }) => status?.status !== 'connected');
        const failed = waited.find(({ status }) => status && status.status !== 'pending');
        if (failed) return { name: failed.name, error: failed.status.error ?? failed.status.status };
        if (!waited.length) {
          connected ??= Date.now();
          // Its tools come a moment after. One with none is not waited for forever.
          const tools = await ctx.tool.list();
          const empty = names.filter((name) => !tools.some((tool) => tool.id.startsWith(name + '_')));
          if (!empty.length || Date.now() > connected + 10_000) {
            theirs.push(...tools.map((tool) => tool.id).filter((id) => names.some((name) => id.startsWith(name + '_'))));
            for (const name of empty) await quietly({ type: 'empty', name });
            return;
          }
        }
        await pause(25);
      }
    };
    let main; // the session of the run; the others are its subagents'
    await ctx.session.hook('prompt', async (e) => {
      if (!e.prompt.text.startsWith(O.mark)) return;
      // They were there a moment ago, but OpenCode can lose them again while it starts.
      for (let n = 0; n < 200 && (await missing()).length; n++) await pause(25);
      e.prompt.text = e.prompt.text.slice(O.mark.length);
      main = e.sessionID;
    });
    await ctx.session.hook('title', (e) => { e.result = O.title; });
    await ctx.session.hook('context', async (e) => {
      // The model would say that it has no such tool, and the run would look like a success.
      if (e.sessionID === main && (O.mcp?.tools ?? []).some((name) => !e.tools[name]) && (!O.nested || (await missing()).length)) throw new Error('OpenCode lost the app\'s tools');
      // One that ends later only makes its calls fail.
      if (e.sessionID === main && theirs.splice(0).some((name) => !e.tools[name])) throw new Error('OpenCode lost the tools of the app\'s MCP servers');
      for (const name of ['shell', 'subagent']) {
        const tool = e.tools[name];
        if (!tool?.input?.properties?.background) continue;
        const { background, ...properties } = tool.input.properties;
        e.tools[name] = { ...tool, input: { ...tool.input, properties } };
      }
      if (O.system && e.sessionID === main) e.system.push({ type: 'text', text: O.system });
    });

    // What is at work besides the session's own turn: subagents, commands in the background, and what they have to say to it.
    const work = new Set();
    const told = new Set(); // what has ended already, in case that is known before the call that began it returns
    let turn; // how the session's last turn ended; nothing while it is in one
    let finish;
    const late = new Map();
    const reported = (session) => { clearTimeout(late.get(session)); late.delete(session); work.delete('report ' + session); };
    const events = async () => {
      for await (const { type, data } of ctx.event.subscribe()) {
        if ((type === 'session.step.ended' || type === 'session.step.failed' || type === 'session.usage.recorded') && data.tokens) await quietly({ type: 'used', tokens: data.tokens, cost: data.cost });
        const session = data?.sessionID;
        if (session === main) {
          // A message is taken along when a step begins. The model has it once that step has said something.
          if (type === 'session.step.started') for (const id of read.splice(0)) before.push(id);
          if ((type === 'session.step.first-token' || type === 'session.step.ended') && before.length) await quietly({ type: 'seen', ids: before.splice(0), step: data.assistantMessageID });
          if (mute && /^session\.(text|reasoning)\.ended$/.test(type)) await quietly({ type: 'said', kind: type.split('.')[1], text: data.text });
        }
        if (type === 'session.step.started' && session === main && data.model) await quietly({ type: 'model', model: data.model.providerID + '/' + data.model.id });
        if (type === 'session.step.ended' && session === main) finish = data.finish;
        const [, how] = /^session\.execution\.(started|succeeded|failed|interrupted)$/.exec(type) ?? [];
        if (how) {
          if (session !== main) {
            if (how === 'started') work.add(session);
            else {
              work.delete(session);
              // Its report comes a moment later. When none does, that must not keep the run waiting.
              reported(session);
              work.add('report ' + session);
              late.set(session, setTimeout(() => { reported(session); void settle(); }, 5000));
            }
          } else {
            turn = how === 'started' ? undefined : { session, how, finish, error: data.error };
            if (how === 'started') { finish = undefined; calm(); }
            if (how === 'interrupted') cut = true;
            // With a message in the inbox OpenCode begins another turn after one that failed.
            if (how === 'failed' && (adding || unread.size)) { mute = true; await quietly({ type: 'failed', error: data.error }); }
            if (!hearing) { hearing = true; void hear(); }
          }
        } else if (type === 'session.inbox.enqueued' && data.item.payload?.metadata?.yoke) unread.set(data.inboxID, data.item.payload.metadata.yoke);
        else if (type === 'session.inbox.delivered' && unread.has(data.inboxID)) {
          read.push(unread.get(data.inboxID));
          unread.delete(data.inboxID); gone.add(data.inboxID);
        } else if (type === 'session.inbox.cancelled' && unread.has(data.inboxID)) {
          lost.add(unread.get(data.inboxID));
          await quietly({ type: 'lost', id: unread.get(data.inboxID) });
          unread.delete(data.inboxID); gone.add(data.inboxID);
        } else if (type === 'session.inbox.enqueued') {
          const { childID, shellID, jobID } = data.item.payload?.metadata ?? {};
          work.add(data.inboxID); reported(childID); for (const id of [shellID, jobID]) { told.add(id); work.delete(id); }
        } else if (type === 'session.inbox.delivered' || type === 'session.inbox.cancelled') work.delete(data.inboxID);
        else continue;
        await settle();
      }
    };
    // What the app says to the agent while it works, one at a time so that they stay in order.
    const unread = new Map(); // in the session's inbox: its id there, and the app's
    const gone = new Set(); // no longer in it
    const read = []; // in the conversation
    const before = []; // and there when the model's step began
    let taken = 0;
    let adding = false;
    let hearing = false;
    let silent;
    const calm = () => { clearTimeout(silent); silent = undefined; };
    const lost = new Set(); // taken out of it, perhaps before it was said to be there
    let cut = false; // interrupted while one was added
    let mute = false; // its client is told nothing of a turn that follows one that failed
    const hear = async () => {
      for (let failures = 0; failures < 20;) {
        let next;
        try { next = await tell({ type: 'next' }); failures = 0; } catch { failures++; await pause(250); continue; }
        const { id, text } = next;
        if (id === undefined) return; // the run is over
        taken++;
        adding = true;
        cut = false;
        calm(); // the wait begins again once this one is there
        let error;
        try {
          // It would begin another turn, of a run that is over.
          if (turn && (turn.how === 'interrupted' || turn.how === 'failed' && !unread.size)) throw new Error('its turn is over');
          const item = await ctx.session.prompt({ sessionID: main, text, delivery: 'steer', metadata: { yoke: id } });
          if (!gone.has(item.id)) unread.set(item.id, id); // its event may come later
          if (cut) await Promise.resolve(ctx.session.interrupt({ sessionID: main, resume: false })).catch(() => {}); // the run was stopped meanwhile: no other turn
        } catch (e) { error = e?.message ?? String(e); }
        await quietly({ type: 'message', id, error });
        if (lost.has(id)) await quietly({ type: 'lost', id });
        adding = false;
        await settle();
      }
    };
    let said;
    const settle = async () => {
      if (!turn) return;
      if (turn.how !== 'interrupted' && (adding || unread.size)) { // it goes on with those, and if not, that was the end
        if (!adding) silent ??= setTimeout(() => { calm(); unread.clear(); void settle(); }, 3000);
        return;
      }
      if (turn.how !== 'succeeded' || !work.size) await quietly({ type: 'over', ...turn, taken });
      else if (!said) { said = true; await quietly({ type: 'waiting' }); }
    };
    // Without them nobody would learn that the run is over.
    void events().catch(() => {}).then(() => quietly({ type: 'over', session: main, how: 'failed', error: { message: 'OpenCode no longer said what it was doing' } }));
    void (async () => {
      for (;;) {
        const listed = await ctx.plugin.list();
        const active = (listed.data ?? listed).filter((plugin) => plugin.state.status === 'active');
        if (active.some((plugin) => plugin.id === 'yoke')) break;
        await pause(25);
      }
      // Only now: the user's agents, when they are loaded, come after this plugin.
      await ctx.agent.transform((agents) => {
        for (const { id, hidden, ...agent } of structuredClone(agents.list())) {
          if (hidden) continue;
          // Its script tool would have no tools to call.
          if (!O.nested) agent.permissions.push({ action: 'execute', resource: '*', effect: 'deny' });
          agents.update(O.agent + id, (own) => { Object.assign(own, agent); });
          agents.remove(id);
        }
        agents.default(O.agent + 'build');
      });
      for (;;) {
        if (!(await missing()).length) break;
        await pause(25);
      }
      const failed = await started();
      const listed = await ctx.plugin.list();
      const others = (listed.data ?? listed).filter((plugin) => plugin.source.type !== 'builtin' && plugin.state.status === 'active' && plugin.id !== 'yoke');
      await quietly({ type: 'ready', version: ctx.app.version, pid: process.pid, plugins: others.map((plugin) => plugin.id), failed });
    })().catch(() => {});
  },
};
`;
