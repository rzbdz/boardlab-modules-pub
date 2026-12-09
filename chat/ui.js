// chat/ui.ts
import { call, custom, text } from "boardlab/ui";
var WAIT = 25;
var IDLE_MS = 5e3;
var live = null;
var known = [];
var since = 0;
var started = false;
var following = null;
var sessionsOf = (state, own) => {
  const part = own ?? state.chat;
  if (part && Array.isArray(part.sessions)) return part;
  return { sessions: [], agents: 0 };
};
var newest = (list) => list.slice().sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0] ?? null;
var topId = (session) => session?.messages.reduce((at, message) => Math.max(at, message.id), 0) ?? 0;
function begin(session) {
  const next = session?.name ?? null;
  if (started && next === following) return;
  following = next;
  since = next && live?.name === next ? Math.max(since, topId(live)) : topId(session);
  if (started) return;
  started = true;
  void loop();
}
async function loop() {
  for (; ; ) {
    try {
      if (following) {
        const answer = await call("GET", `api/chat/wait?name=${encodeURIComponent(following)}&since=${since}&wait=${WAIT}`);
        if (answer.session.name === following) {
          live = answer.session;
          since = Math.max(since, topId(answer.session));
          known = [answer.session, ...known.filter((item) => item.name !== answer.session.name)];
          if (answer.session.closed) following = null;
        }
      } else {
        const answer = await call("GET", "api/chat/sessions");
        known = answer.sessions;
        const first = newest(answer.sessions);
        if (first) {
          following = first.name;
          live = first;
          since = topId(first);
        } else await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 3e3));
    }
  }
}
function richText(source) {
  const out = [];
  let code = null;
  const close = () => {
    if (code) {
      const body = code.join("\n").trim();
      if (body) out.push({ code: body });
      code = null;
    }
  };
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      if (code) close();
      else code = [];
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    if (!line.trim()) continue;
    inlineLine(line, out);
  }
  close();
  const trimmed = out.length && out[out.length - 1] === "\n" ? out.slice(0, -1) : out;
  return trimmed.length ? trimmed : source;
}
function inlineLine(line, out) {
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g;
  let last = 0, match;
  while (match = pattern.exec(line)) {
    if (match.index > last) out.push(line.slice(last, match.index));
    const [, code, bold, label, href] = match;
    if (code !== void 0) out.push({ code });
    else if (bold !== void 0) out.push({ strong: bold });
    else if (label !== void 0 && href !== void 0) out.push(/^(https?:\/\/|\.{0,2}\/|#)/i.test(href) ? { link: label, href } : `${label} (${href})`);
    last = pattern.lastIndex;
  }
  if (last < line.length) out.push(line.slice(last));
  out.push("\n");
}
function conversation(session, you) {
  const body = [];
  if (!session.messages.length) {
    body.push(text(session.agent ? `${session.agent} \u5728\u542C\uFF0C\u8BF4\u4E00\u53E5\u5427\u3002` : `\u6CA1\u6709 agent \u5728\u542C\uFF1A\u8BA9\u5B83\u5728\u540E\u53F0\u8DD1 boardlab chat --session ${session.name} --poll`, session.agent ? "neutral" : "warn"));
  }
  for (const message of session.messages) {
    const who = message.by === "person" ? message.holder === you ? "\u4F60" : message.holder : message.holder;
    body.push(text([{ time: message.at }, ` ${who}: `, ...Array.isArray(richText(message.text)) ? richText(message.text) : [richText(message.text)]], message.by === "person" ? "mine" : "neutral"));
  }
  if (session.closed) body.push(text("\u8FD9\u6B21\u5BF9\u8BDD\u5DF2\u7ECF\u7ED3\u675F\u3002\u8BA9 agent \u518D\u5F00\u4E00\u4E2A\uFF0C\u6216\u8005\u5728\u4E0B\u9762\u5F00\u4E00\u4E2A\u65B0\u7684\u3002", "neutral"));
  return body;
}
function windowBody(session, you) {
  const body = [];
  if (!session) {
    body.push(text('\u8FD8\u6CA1\u6709\u5BF9\u8BDD\u3002\u8BA9 agent \u5728\u540E\u53F0\u8DD1 boardlab chat --reply "\u2026" \u5F00\u4E00\u4E2A\uFF0C\u6216\u8005\u5728\u4E0B\u9762\u8D77\u4E00\u4E2A\u540D\u5B57\u5F00\u3002', "neutral"));
    body.push({
      kind: "form",
      submitLabel: "\u5F00\u59CB",
      note: "\u8D77\u4E00\u4E2A\u77ED\u540D\u5B57\uFF0C\u8BA9 agent \u7528 boardlab chat --session <\u540D\u5B57> --poll \u52A0\u5165",
      fields: [{ kind: "text", id: "name", label: "\u5BF9\u8BDD\u540D\u5B57", initial: "", placeholder: "\u4F8B\u5982 release-check", required: true }],
      submit: { kind: "action", id: "open", label: "\u5F00\u59CB", async run(input) {
        const name = String(input.name ?? "").trim();
        const session2 = await call("POST", "api/chat/open", { name, title: name });
        live = session2;
        known = [session2, ...known.filter((item) => item.name !== session2.name)];
        since = topId(session2);
        return { message: `\u5BF9\u8BDD ${session2.name} \u5DF2\u5F00\uFF1A\u8BA9 agent \u8DD1 boardlab chat --session ${session2.name} --poll` };
      } }
    });
    return body;
  }
  body.push(...conversation(session, you));
  if (!session.closed) {
    body.push({
      kind: "form",
      submitLabel: "\u8BF4",
      note: session.agent ? `${session.agent} \u5728\u542C` : "\u6CA1\u6709 agent \u5728\u542C\uFF1A\u7B49\u5B83\u6253\u5F00 boardlab chat --poll",
      fields: [{ kind: "text", id: "text", label: "\u8BF4\u4E00\u53E5", placeholder: session.agent ? "\u8981\u95EE agent \u4EC0\u4E48\uFF1F" : "\u8FD8\u6CA1\u6709 agent \u5728\u542C", ...session.agent ? {} : { disabled: true } }],
      submit: { kind: "action", id: "say", label: "\u8BF4", async run(input) {
        const message = await call("POST", "api/chat/reply", { name: session.name, text: String(input.text ?? "") });
        return { message: `\u5DF2\u8BF4\u51FA\u53BB\uFF08#${message.id}\uFF09` };
      } }
    });
  }
  return body;
}
var ui = {
  module: "chat",
  own: (state) => state.chat ?? {},
  views(state, context) {
    const fromState = newest(sessionsOf(state, context.own).sessions);
    const session = live ?? known[0] ?? fromState;
    begin(session);
    const you = state.you ?? "";
    const toolbar = session && !session.closed ? [{ kind: "actions", actions: [{ kind: "action", id: "close", label: "\u7ED3\u675F\u5BF9\u8BDD", async run() {
      live = await call("POST", "api/chat/close", { name: session.name });
      return { message: `\u5BF9\u8BDD ${session.name} \u5DF2\u7ED3\u675F` };
    } }] }] : [];
    return [{
      id: "chat",
      // A window over the page rather than a tab: `floating` asks the frontend to draw it as one.
      slot: "page",
      title: "\u5BF9\u8BDD",
      floating: true,
      body: [custom("chat.panel", { title: session?.title ?? "\u548C agent \u5BF9\u8BDD", icon: "spark", session: session?.name, agent: session?.agent ?? null, closed: session?.closed ?? false, toolbar }, windowBody(session, you))]
    }];
  }
};
export {
  richText,
  ui
};
