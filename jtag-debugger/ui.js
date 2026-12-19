// jtag-debugger/ui.ts
import { call, custom, text } from "boardlab/ui";
var debuggers = [];
var snapshots = [];
var read = false;
var reading = false;
var epoch = 0;
var failed = false;
var started = false;
var lastRead = 0;
var pending = Promise.resolve();
function refresh() {
  if (reading) return pending;
  reading = true;
  pending = call("GET", "api/jtag/debuggers").then((answer) => {
    debuggers = answer.debuggers || [];
    snapshots = answer.snapshots || [];
    read = true;
    failed = false;
    epoch++;
  }).catch(() => {
    failed = true;
  }).finally(() => {
    reading = false;
  });
  return pending;
}
function begin() {
  if (Date.now() - lastRead < 800) return;
  lastRead = Date.now();
  if (started) {
    void refresh();
    return;
  }
  started = true;
  void refresh();
  setInterval(() => void refresh(), 6e3);
}
function snapOf(id) {
  return snapshots.find((item) => item.host === id);
}
var badness = (state) => state === "halted" ? 0 : state === "running" ? 2 : 1;
function summaryOf(targets) {
  const counts = /* @__PURE__ */ new Map();
  for (const target of targets) counts.set(target.state, (counts.get(target.state) ?? 0) + 1);
  return `\u76EE\u6807 ${targets.length} \u4E2A\uFF08${[...counts].map(([state, n]) => `${state} ${n}`).join(" \xB7 ")}\uFF09`;
}
function logView(debuggerId) {
  return {
    kind: "live",
    height: "large",
    stream: {
      id: `jtag-openocd-log-${debuggerId}`,
      open(sink) {
        const source = new EventSource(`api/jtag/openocd/log?debugger=${encodeURIComponent(debuggerId)}`);
        source.addEventListener("line", (event) => sink.line(String(event.data)));
        return () => source.close();
      }
    }
  };
}
function manager(boards, here) {
  const body = [];
  if (!read) body.push(text(failed ? "\u8BFB\u4E0D\u5230\u8C03\u8BD5\u5668\uFF1Aboardd \u6682\u65F6\u6CA1\u6709\u56DE\u7B54\uFF08\u7A0D\u540E\u81EA\u52A8\u91CD\u8BD5\uFF09\u3002" : "\u6B63\u5728\u8BFB\u8C03\u8BD5\u5668\u2026", failed ? "warn" : "neutral"));
  else if (failed) body.push(text("\u8BFB\u4E0D\u5230\u8C03\u8BD5\u5668\uFF1A\u4E0B\u9762\u662F\u4E0A\u4E00\u6B21\u8BFB\u5230\u7684\uFF0C\u53EF\u80FD\u5DF2\u7ECF\u4E0D\u662F\u73B0\u5728\u8FD9\u6837\uFF08\u7A0D\u540E\u81EA\u52A8\u91CD\u8BD5\uFF09\u3002", "warn"));
  else if (!debuggers.length) body.push(text("\u8FD8\u6CA1\u6709\u8C03\u8BD5\u5668\u3002\u5728 boardd.json \u91CC\u7ED9 jtag-debugger \u52A0\u4E0A hosts\uFF08id\u3001ssh\u3001tcl\u3001gdb\uFF09\u3002", "warn"));
  else if (snapshots.some((item) => item.reading) && !snapshots.some((item) => (item.targets?.length ?? 0) > 0)) body.push(text("\u6B63\u5728\u8BFB\u76EE\u6807\u548C\u5BC4\u5B58\u5668\u2026", "neutral"));
  for (const item of debuggers) {
    const snap = snapOf(item.id);
    const attached = item.attached;
    const offline = snap?.probe === "gone";
    const lost = attached && item.gdb === "lost";
    const unexamined = snap?.examined === false;
    const lostText = item.lostReason || snap?.lostReason || "Remote communication error / Target disconnected".trim();
    const advice = item.advice || snap?.advice || void 0;
    body.push({
      kind: "group",
      title: item.title || item.id,
      body: [
        ...offline ? [text(`\u68C0\u6D4B\u5230\u8C03\u8BD5\u5668\u5DF2\u6389\u7EBF\uFF1A${item.ssh} \u4E0A\u7684 OpenOCD \u8FD8\u5728\uFF0C\u4F46 JTAG \u76EE\u6807\u5168\u90E8\u662F tap-disabled\uFF08${snap?.probeReason ?? "probe gone"}\uFF09\u2014\u2014\u63A2\u9488\u88AB\u62D4\u4E0B\u6216\u65AD\u7535\u4E86\u3002\u63D2\u56DE\u53BB\u540E\u70B9\u300C\u91CD\u5F00\u8C03\u8BD5\u300D\u3002`, "warn")] : [],
        ...!offline && unexamined ? [text(`\u76EE\u6807\u6CA1\u6709\u901A\u8FC7 examination\uFF08${snap?.lostReason || item.lostReason || "not examined / Examination failed"}\uFF09\uFF1A\u677F\u5B50\u53EF\u80FD\u521A\u590D\u4F4D\u6216\u8FD8\u6CA1\u4E0A\u7535\u3002\u70B9\u300C\u91CD\u5F00\u8C03\u8BD5\u300D\u4F1A\u91CD\u542F OpenOCD \u5E76\u7B49\u76EE\u6807\u771F\u7684\u88AB\u8BC6\u522B\u3001gdb \u8FDE\u4E0A\u4E3A\u6B62\u3002`, "warn")] : [],
        ...!offline && advice ? [text(`\u5904\u7406\u5EFA\u8BAE\uFF1A${advice}`, "warn")] : [],
        ...snap?.tclPaused ? [text("\u8C03\u8BD5\u4F1A\u8BDD\u5360\u7528\u4E2D\uFF1A\u5468\u671F\u6027\u5FEB\u7167\u53EA\u8BFB\u76EE\u6807\u8868\uFF0C\u4E0D\u53D1 halt/reg\uFF08\u4E0D\u4F1A\u6253\u6270 gdb \u548C OpenOCD\uFF09\u3002", "neutral")] : [],
        {
          kind: "facts",
          items: [
            { label: "\u4E3B\u673A", value: { code: item.ssh } },
            ...item.shellOn ? [{ label: "gdb \u8DD1\u5728", value: { code: item.shellOn } }] : [],
            { label: "\u63A5\u7EBF", value: attached ? { strong: `\u5DF2\u63A5\u5728 ${attached}` } : { muted: "\u672A\u63A5" } },
            ...attached ? [{ label: "\u6807\u8BB0\u8005", value: { code: item.holder || "\u2014" } }] : [],
            ...offline ? [{ label: "\u8C03\u8BD5\u5668", value: { warn: "\u5DF2\u6389\u7EBF\uFF08tap-disabled\uFF09\uFF1A\u68C0\u67E5 JTAG \u7EBF\uFF0C\u7136\u540E\u70B9\u300C\u91CD\u5F00\u8C03\u8BD5\u300D" } }] : [],
            ...!offline && unexamined ? [{ label: "\u76EE\u6807", value: { warn: `\u672A\u901A\u8FC7 examination\uFF1A${snap?.lostReason || item.lostReason || "not examined"}\uFF08\u70B9\u300C\u91CD\u5F00\u8C03\u8BD5\u300D\uFF09` } }] : [],
            // gdb lost its target (the board was reset, OpenOCD restarted): a button, not a hidden recovery.
            ...lost && !unexamined ? [{ label: "gdb", value: { warn: `\u5DF2\u65AD\u5F00\uFF08${lostText}\uFF09\uFF1A\u70B9\u300C\u91CD\u5F00\u8C03\u8BD5\u300D` } }] : []
          ]
        },
        // The state tab's material lives here too, so the window is useful before attaching. A K3 has sixteen harts, so
        // the targets are a collapsed list with the worst state first, not a table that pushes the actions off-screen.
        ...snap && snap.registers && snap.registers.length ? [{
          kind: "table",
          columns: [{ key: "r", title: "\u5BC4\u5B58\u5668" }, { key: "v", title: "\u503C" }],
          rows: snap.registers.map((entry) => ({ key: entry.label, cells: { r: entry.label, v: { code: entry.value } } }))
        }] : [],
        ...snap && snap.targets && snap.targets.length ? [{
          kind: "details",
          summary: summaryOf(snap.targets),
          load: async () => [{
            kind: "table",
            columns: [{ key: "t", title: "\u76EE\u6807" }, { key: "s", title: "\u72B6\u6001" }],
            rows: [...snap.targets].sort((a, b) => badness(a.state) - badness(b.state) || a.name.localeCompare(b.name)).map((target) => ({ key: target.name, cells: { t: target.name, s: target.state }, tone: target.state === "halted" ? "warn" : "neutral" }))
          }]
        }] : [],
        // Most harts were not examined (a K3 that only brings one core online): a 1x1 host is the fix, said where the
        // target list is read rather than left for someone to guess from fifteen `unavailable` rows.
        ...snap?.hint ? [text(snap.hint, "warn")] : [],
        // OpenOCD's own log: the errors a page needs to explain "tap-disabled", "scan chain all ones" are only in it.
        // Collapsed, so the window stays readable; it is read only while it is open.
        ...attached ? [{ kind: "details", summary: "OpenOCD \u65E5\u5FD7\uFF08\u5F00\u7740\u7684\u8C03\u8BD5\u5668\u81EA\u5DF1\u6253\u5370\u7684\uFF09", load: async () => [logView(item.id)] }] : [],
        attached ? {
          kind: "actions",
          actions: [
            {
              kind: "action",
              id: `restart-${item.id}`,
              label: "\u91CD\u5F00\u8C03\u8BD5",
              intent: "neutral",
              confirm: { title: "\u91CD\u5F00\u8C03\u8BD5\uFF1F", body: "\u677F\u5B50\u590D\u4F4D\u540E\uFF0C\u65E7\u7684 gdb \u8FDE\u4E0D\u4E0A\u3001OpenOCD \u4E5F\u4E0D\u518D\u8BA4\u76EE\u6807\uFF1A\u914D\u7F6E\u4E86\u542F\u52A8\u547D\u4EE4\u65F6\u5148\u505C\u6389 OpenOCD \u91CD\u65B0\u8D77\uFF0C\u518D\u5F00\u4E00\u4E2A\u65B0\u7684 gdb\uFF1B\u6CA1\u914D\u7F6E\u5C31\u53EA\u91CD\u5F00 gdb\u3002", action: "\u91CD\u5F00" },
              extra: { panel: "jtag-debugger.panel", veil: "\u6B63\u5728\u91CD\u5F00\u8C03\u8BD5\uFF08OpenOCD \u4E0E gdb\uFF09\u2026" },
              run: async () => {
                const done = await call("POST", "api/jtag/shell/reset", { debugger: item.id });
                refresh();
                if (!done.ok) throw new Error(`${done.note || "\u91CD\u5F00\u5931\u8D25"}${done.logTail ? `
OpenOCD \u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
                return { message: done.note ? `\u5DF2\u91CD\u5F00\uFF1B${done.note}` : "\u5DF2\u91CD\u5F00\uFF08\u542B OpenOCD\uFF09\uFF1A\u76EE\u6807\u5DF2\u901A\u8FC7 examination\uFF0Cgdb \u5DF2\u8FDE\u4E0A" };
              }
            },
            {
              kind: "action",
              id: `detach-${item.id}`,
              label: "\u62D4\u4E0B",
              intent: "danger",
              confirm: { title: `\u62D4\u4E0B\u8C03\u8BD5\u5668 ${item.title || item.id}\uFF1F`, body: "\u4F1A\u7ED3\u675F\u5B83\u7684 gdb/tmux \u4F1A\u8BDD\uFF0C\u5E76\u505C\u6389\u5B83\u7AEF\u53E3\u4E0A\u7684 OpenOCD\uFF08\u5305\u62EC\u624B\u5DE5\u8D77\u7684\u540C\u7AEF\u53E3\u5B9E\u4F8B\uFF09\uFF0C\u7B49\u7AEF\u53E3\u91CA\u653E\u540E\u62A5\u544A\u6E05\u7406\u7ED3\u679C\u3002", action: "\u62D4\u4E0B" },
              run: async () => {
                const done = await call("POST", "api/jtag/detach", { debugger: item.id });
                refresh();
                const cleanup = done.cleanup;
                if (!cleanup) return { message: "\u5DF2\u62D4\u4E0B" };
                const killed = cleanup.killed.length ? cleanup.killed.map((entry) => `${entry.name} pid ${entry.pid}`).join("\u3001") : "\u65E0\u6B8B\u7559\u8FDB\u7A0B";
                if (!cleanup.ok) throw new Error(`\u5DF2\u62D4\u4E0B\uFF0C\u4F46\u6CA1\u6E05\u5E72\u51C0\uFF1A${cleanup.failures.join("\uFF1B") || "\u7AEF\u53E3/\u8FDB\u7A0B\u4ECD\u88AB\u5360\u7528"}\uFF08\u5DF2\u7ED3\u675F\uFF1A${killed}\uFF09`);
                return { message: `\u5DF2\u62D4\u4E0B\u5E76\u6E05\u5E72\u51C0\uFF08\u5DF2\u7ED3\u675F\uFF1A${killed}\uFF09` };
              }
            }
          ]
        } : {
          kind: "form",
          submitLabel: "\u6807\u8BB0\u63A5\u4E0A",
          fields: [
            // The board whose page the person is on is the obvious answer: attaching it to this bench's board.
            {
              kind: "choice",
              id: "board",
              label: "\u63A5\u5728\u54EA\u5757\u677F\u5B50",
              initial: here && boards.includes(here) ? here : void 0,
              options: (here && boards.includes(here) ? [here, ...boards.filter((name) => name !== here)] : boards).map((name) => ({ value: name, label: name }))
            },
            { kind: "text", id: "purpose", label: "\u7528\u9014", placeholder: "\u770B\u542F\u52A8\u6D41\u7A0B / \u8C03\u5185\u6838 panic\u2026" }
          ],
          submit: {
            kind: "action",
            id: `attach-${item.id}`,
            label: "\u6807\u8BB0\u63A5\u4E0A",
            intent: "primary",
            run: async (values) => {
              const board = String(values.board || "");
              if (!board) throw new Error("\u5148\u9009\u4E00\u5757\u677F\u5B50");
              await call("POST", "api/jtag/attach", { debugger: item.id, board, purpose: String(values.purpose || "JTAG \u8C03\u8BD5") });
              refresh();
              return { message: `\u5DF2\u6807\u8BB0\uFF1A${item.title || item.id} \u63A5\u5728 ${board}` };
            }
          }
        }
      ]
    });
  }
  return body;
}
var ui = {
  module: "jtag-debugger",
  views(state, context) {
    void epoch;
    begin();
    const boards = (state?.boards ?? []).map((board) => board.name);
    const here = context?.board;
    const attached = debuggers.find((item) => item.attached && here && item.attached === here) ?? debuggers.find((item) => item.attached);
    const body = manager(boards, here);
    const title = "\u8C03\u8BD5\u5668";
    const offline = attached ? snapOf(attached.id)?.probe === "gone" : false;
    const unexamined = attached ? snapOf(attached.id)?.examined === false : false;
    const broken = attached && (offline || unexamined || attached.gdb === "lost");
    const toolbar = attached ? [{
      kind: "actions",
      actions: [{
        kind: "action",
        id: "restart-bar",
        label: offline ? "\u8C03\u8BD5\u5668\u6389\u7EBF \xB7 \u91CD\u5F00" : unexamined ? "\u76EE\u6807\u672A\u8BC6\u522B \xB7 \u91CD\u5F00" : attached.gdb === "lost" ? "\u5DF2\u65AD\u5F00 \xB7 \u91CD\u5F00" : "\u91CD\u5F00\u8C03\u8BD5",
        intent: broken ? "primary" : "neutral",
        confirm: { title: "\u91CD\u5F00\u8C03\u8BD5\uFF1F", body: "\u677F\u5B50\u590D\u4F4D\u540E\uFF0C\u65E7\u7684 gdb \u8FDE\u4E0D\u4E0A\u3001OpenOCD \u4E5F\u4E0D\u518D\u8BA4\u76EE\u6807\uFF1A\u4F1A\u5148\u505C\u6389 OpenOCD \u91CD\u65B0\u8D77\uFF08\u914D\u7F6E\u4E86\u542F\u52A8\u547D\u4EE4\u65F6\uFF09\uFF0C\u7B49\u76EE\u6807\u771F\u6B63\u901A\u8FC7 examination\u3001\u65B0\u7684 gdb \u771F\u6B63\u8FDE\u4E0A\u624D\u7B97\u91CD\u5F00\u6210\u529F\u3002", action: "\u91CD\u5F00" },
        extra: { panel: "jtag-debugger.panel", veil: "\u6B63\u5728\u91CD\u5F00\u8C03\u8BD5\uFF08OpenOCD \u4E0E gdb\uFF09\u2026" },
        run: async () => {
          const done = await call("POST", "api/jtag/shell/reset", { debugger: attached.id });
          refresh();
          if (!done.ok) throw new Error(`${done.note || "\u91CD\u5F00\u5931\u8D25"}${done.logTail ? `
OpenOCD \u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
          return { message: done.note ? `\u5DF2\u91CD\u5F00\uFF1B${done.note}` : "\u5DF2\u91CD\u5F00\uFF08\u542B OpenOCD\uFF09\uFF1A\u76EE\u6807\u5DF2\u901A\u8FC7 examination\uFF0Cgdb \u5DF2\u8FDE\u4E0A" };
        }
      }]
    }] : [];
    return [{
      id: "jtag",
      // A resource over the page, not a tab: `floating` asks the frontend to draw it as a window over the page. It is
      // drawn only while a board's own page is open (the debugger is carried to that bench's board), and a frontend
      // that does not float views draws the body as an ordinary page view instead.
      slot: "page",
      title: "\u8C03\u8BD5\u5668",
      help: "jtag-debugger/jtag",
      floating: true,
      body: [custom("jtag-debugger.panel", {
        title,
        icon: "plug",
        board: here,
        tabTitle: "\u7BA1\u7406",
        toolbar,
        // Attached: the window gains a Shell tab (a terminal at the module's own api) beside 管理.
        ...attached ? { terminal: { api: "api/jtag/shell", id: attached.id } } : {}
      }, body)]
    }];
  },
  // The manager shows the latest read whenever the page draws it (the page redraws on boardd's changes and on its own
  // poll); the Shell tab is live over SSE. `begin` owns this module's poll.
  extra: { refresh }
};
export {
  refresh,
  ui
};
