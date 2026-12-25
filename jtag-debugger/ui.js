// jtag-debugger/ui.ts
import { call, custom, text } from "boardlab/ui";

// jtag-debugger/profiles.ts
var VIRT2PHYS_MODES = ["off", "on", "sw", "hw", "none"];
var MEM_ACCESS_MODES = ["sysbus", "abstract", "progbuf", "none"];
var TOPOLOGY_CHOICES = ["1x1", "2x2", "4x4"];
var SCENARIOS = [
  {
    id: "physical",
    label: "physical/MMIO",
    about: "\u5916\u8BBE\u5BC4\u5B58\u5668 / BROM / MMIO\uFF1A\u7269\u7406\u5730\u5740 + DM sysbus\uFF08\u4E0D\u7ECF program buffer\uFF09",
    virt2phys: "off",
    memAccess: "sysbus",
    note: "\u8BFB\u5199\u7269\u7406\u5730\u5740\uFF08\u5982 0xd428285c\uFF09\uFF1B\u5199 MMIO \u4E0D\u4F1A\u518D\u56E0 progbuf \u628A DM \u5361 busy\u3002"
  },
  {
    id: "linux-virtual",
    label: "linux-virtual",
    about: "Linux \u5185\u6838\u865A\u62DF\u5730\u5740\uFF1Avirt2phys \u8F6F\u4EF6\u9875\u8868\u904D\u5386\uFF08sw\uFF09\uFF0Cmem_access \u7528 OpenOCD \u9ED8\u8BA4",
    virt2phys: "sw",
    memAccess: "none",
    note: "\u9700\u8981\u5185\u6838\u7B26\u53F7\uFF08vmlinux\uFF09\uFF1Bgdb \u8BBF\u95EE\u865A\u62DF\u5730\u5740\u65F6 OpenOCD \u505A sw/hw \u9875\u8868\u904D\u5386\uFF0Cmem_access \u4E0D\u5F3A\u5236 sysbus\uFF08\u53EF\u7528 --mem-access \u8986\u76D6\uFF09\u3002"
  },
  {
    id: "firmware",
    label: "firmware/boot",
    about: "\u56FA\u4EF6 / U-Boot / BROM \u542F\u52A8\u9636\u6BB5\uFF1A\u7269\u7406\u5730\u5740 + sysbus\uFF1B\u5148\u4E0A\u7535\u5230\u76EE\u6807\u9636\u6BB5\u518D attach",
    virt2phys: "off",
    memAccess: "sysbus",
    note: "\u5148\u7ED9\u677F\u5B50\u4E0A\u7535\uFF0C\u7B49\u4E32\u53E3\u5230 BROM/U-Boot \u76EE\u6807\u9636\u6BB5\u540E\u518D attach/reset\uFF1B\u8FDE\u4E0A\u540E\u76EE\u6807\u505C\u5728 halted\uFF0C\u8981\u7EE7\u7EED\u8DD1\u4E32\u53E3\u6216 boardlab boot \u5148\u6267\u884C jtag continue\u3002"
  }
];
function extractOverrideFields(flags) {
  const get = (name) => flags instanceof Map ? (() => {
    const value = flags.get(name);
    return typeof value === "string" ? value : void 0;
  })() : flags[name];
  const fields = {
    scenario: get("mode") ?? get("scenario"),
    topology: get("topology"),
    cores: get("cores"),
    clusters: get("clusters"),
    coreIds: get("coreids") ?? get("coreIds"),
    virt2phys: get("virt2phys"),
    memAccess: get("mem-access") ?? get("memAccess"),
    timeoutSec: get("timeout") ?? get("timeoutSec"),
    cfg: get("cfg"),
    log: get("log"),
    profile: get("profile"),
    running: get("running")
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== void 0 && value !== null && value !== ""));
}
var HALTED_HINT = (id) => `\u76EE\u6807\u5904\u4E8E halted\uFF08gdb attach \u4F1A\u505C\u4F4F\u6838\uFF09\uFF1A\u4E32\u53E3\u8F93\u51FA\u4F1A\u505C\u3001boardlab boot \u7684 fastboot stage/continue \u4F1A\u62A5 Write to device failed\uFF1B\u5148 boardlab jtag continue ${id}\uFF08\u9875\u9762\u300C\u7EE7\u7EED\u8FD0\u884C\u300D\uFF09\u518D\u64CD\u4F5C\u4E32\u53E3/\u542F\u52A8`;

// jtag-debugger/ui.ts
var debuggers = [];
var snapshots = [];
var profiles = [];
var snapshotsSaved = [];
var profilesLoaded = false;
var loadedSnapshots = /* @__PURE__ */ new Set();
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
    if (debuggers.length && !profilesLoaded) {
      profilesLoaded = true;
      void fetchProfiles();
    }
    for (const item of debuggers) if (item.attached && !loadedSnapshots.has(item.id)) {
      loadedSnapshots.add(item.id);
      void fetchSnapshots(item.id);
    }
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
function haltedOf(item, snap) {
  if (item.targetState) return item.targetState === "halted";
  const targets = snap?.targets ?? [];
  const usable = targets.filter((target) => target.state !== "unavailable" && target.state !== "tap-disabled");
  return usable.length > 0 && usable.every((target) => target.state === "halted");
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
function normalizeValues(values) {
  return { ...values, scenario: values.scenario ?? values.mode, timeoutSec: values.timeoutSec ?? values.timeout };
}
var scenarioOptions = () => [{ value: "", label: "\u6CBF\u7528\u4E3B\u673A\u8BBE\u7F6E" }, ...SCENARIOS.map((item) => ({ value: item.id, label: `${item.label}\uFF08${item.id}\uFF09` }))];
var topologyOptions = () => [{ value: "", label: "\u6CBF\u7528\u4E3B\u673A\u8BBE\u7F6E" }, ...TOPOLOGY_CHOICES.map((name) => ({ value: name, label: name })), { value: "custom", label: "\u81EA\u5B9A\u4E49 clusters/coreids" }];
var choice = (id, label, values, initial) => ({ kind: "choice", id, label, options: values, ...initial !== void 0 ? { initial } : {} });
function settingsBody(item) {
  const s = item.settings;
  if (!s) return [];
  const facts = {
    kind: "facts",
    items: [
      { label: "\u573A\u666F", value: s.scenario ? { strong: `${s.scenario.label}\uFF08${s.scenario.id}\uFF09` } : { muted: "\u672A\u6307\u5B9A\uFF08\u4E3B\u673A\u9ED8\u8BA4\uFF09" } },
      { label: "\u62D3\u6251", value: s.topology.about },
      { label: "gdb", value: { code: `virt2phys_mode ${s.gdb.virt2phys} \xB7 mem_access ${s.gdb.memAccess} \xB7 timeout ${s.gdb.commandTimeoutSec}s${s.gdb.commandTimeoutConfigured ? "" : "\uFF08\u9ED8\u8BA4\uFF09"}` } },
      { label: "OpenOCD \u5B9E\u9645\u53C2\u6570", value: { code: s.openocd.argv.length ? s.openocd.argv.join(" ") : "\uFF08\u672A\u914D\u7F6E\u542F\u52A8\u547D\u4EE4\uFF09" } },
      { label: "OpenOCD \u65E5\u5FD7", value: { code: s.openocd.logPath } },
      ...s.profile ? [{ label: "profile", value: { code: s.profile } }] : []
    ]
  };
  const form = {
    kind: "form",
    submitLabel: "\u5207\u6362\u8BBE\u7F6E\u5E76\u9A8C\u8BC1",
    note: s.scenario ? `${s.scenario.about}\u3002${s.scenario.note}` : "\u9009\u62E9\u573A\u666F\u4F1A\u663E\u5F0F\u8BBE\u7F6E virt2phys_mode \u4E0E set_mem_access\uFF1B\u5207\u6362\u540E\u81EA\u52A8\u63A2\u9488\u9A8C\u8BC1\uFF08\u8BFB PC + \u68C0\u67E5 OpenOCD \u65E5\u5FD7\uFF09\u3002",
    fields: [
      choice("scenario", "\u573A\u666F", scenarioOptions(), s.scenario?.id ?? ""),
      choice("topology", "\u62D3\u6251\uFF08\u6838\u5E03\u5C40\uFF09", topologyOptions(), s.topology.name ?? ""),
      { kind: "text", id: "clusters", label: "CLUSTERS\uFF08\u81EA\u5B9A\u4E49\u62D3\u6251\uFF09", placeholder: "\u4F8B\u5982 0 1" },
      { kind: "text", id: "coreids", label: "CLUSTERx_COREIDS\uFF08\u81EA\u5B9A\u4E49\u62D3\u6251\uFF09", placeholder: "\u4F8B\u5982 0 1;0 1 2 3" },
      choice("virt2phys", "virt2phys_mode", [{ value: "", label: "\u8DDF\u968F\u573A\u666F/\u4E3B\u673A" }, ...VIRT2PHYS_MODES.map((value) => ({ value, label: value }))], ""),
      choice("memAccess", "set_mem_access", [{ value: "", label: "\u8DDF\u968F\u573A\u666F/\u4E3B\u673A" }, ...MEM_ACCESS_MODES.map((value) => ({ value, label: value }))], ""),
      { kind: "text", id: "timeout", label: "riscv set_command_timeout_sec\uFF08\u79D2\uFF09", placeholder: String(s.gdb.commandTimeoutSec) },
      { kind: "text", id: "cfg", label: "OpenOCD \u914D\u7F6E\u6587\u4EF6\uFF08-f\uFF09", initial: s.openocd.cfgFiles[0] ?? "", placeholder: "/opt/jtag/run/k3.cfg" },
      { kind: "text", id: "log", label: "OpenOCD \u65E5\u5FD7\u8DEF\u5F84", initial: s.openocd.logPath }
    ],
    submit: {
      kind: "action",
      id: `settings-${item.id}`,
      label: "\u5207\u6362\u8BBE\u7F6E\u5E76\u9A8C\u8BC1",
      intent: "primary",
      extra: { panel: "jtag-debugger.panel", veil: "\u6B63\u5728\u5207\u6362\u8BBE\u7F6E\u5E76\u91CD\u5F00 OpenOCD / gdb\u2026" },
      run: async (values) => {
        const fields = extractOverrideFields(normalizeValues(values));
        const done = await call("POST", "api/jtag/settings", { debugger: item.id, ...fields, verify: true });
        refresh();
        if (done.reset && done.reset.ok === false) throw new Error(`\u91CD\u5F00\u5931\u8D25\uFF1A${done.reset.note ?? "\u672A\u901A\u8FC7\u9A8C\u8BC1"}`);
        if (done.verify && !done.verify.ok) throw new Error(`${done.verify.note}${done.verify.logTail ? `
\u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.verify.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
        return { message: done.verify ? `\u5DF2\u5207\u6362\uFF1A${done.verify.note}` : "\u8BBE\u7F6E\u5DF2\u4FDD\u5B58" };
      }
    }
  };
  return [facts, form];
}
function continueAction(item) {
  return {
    kind: "action",
    id: `continue-${item.id}`,
    label: "\u7EE7\u7EED\u8FD0\u884C",
    intent: "primary",
    run: async () => {
      const done = await call("POST", "api/jtag/continue", { debugger: item.id });
      refresh();
      if (!done.ok) throw new Error(`${done.note}${done.advice ? `
\u5904\u7406\u5EFA\u8BAE\uFF1A${done.advice}` : ""}${done.logTail ? `
OpenOCD \u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
      return { message: done.note };
    }
  };
}
function recoveryActions(item) {
  const reset = (label, id, confirmBody) => ({
    kind: "action",
    id: `${id}-${item.id}`,
    label,
    intent: "neutral",
    confirm: { title: `${label}\uFF1F`, body: confirmBody, action: label },
    extra: { panel: "jtag-debugger.panel", veil: "\u6B63\u5728\u91CD\u5F00\u8C03\u8BD5\uFF08OpenOCD \u4E0E gdb\uFF09\u2026" },
    run: async () => {
      const done = await call("POST", "api/jtag/attach/verify", { debugger: item.id, verify: true });
      refresh();
      if (!done.ok || done.verify && !done.verify.ok) throw new Error(`${done.note || done.verify?.note || "\u91CD\u5F00\u5931\u8D25"}${done.advice ? `
\u5904\u7406\u5EFA\u8BAE\uFF1A${done.advice}` : ""}${done.logTail ? `
OpenOCD \u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
      return { message: done.verify?.note || "\u5DF2\u91CD\u5F00\uFF08OpenOCD \u4E0E gdb\uFF09\uFF1A\u76EE\u6807\u5DF2\u901A\u8FC7 examination\uFF0Cgdb \u5DF2\u8FDE\u4E0A" };
    }
  });
  return [
    reset("\u91CD\u5F00 OpenOCD + gdb", "recover-restart", "\u6E05\u7406\u65E7 gdb/tmux \u4E0E OpenOCD\uFF0C\u91CD\u65B0\u542F\u52A8\u5E76\u7B49\u76EE\u6807\u901A\u8FC7 examination\u3001gdb \u8FDE\u4E0A\uFF08\u4E0D\u66FF\u4F60\u505A\u65AD\u7535\u91CD\u4E0A\u7535\uFF09\u3002"),
    reset("\u6211\u5DF2\u65AD\u7535\u91CD\u4E0A\u7535", "recover-power", "\u786E\u8BA4\u677F\u5B50\u5DF2\u65AD\u7535\u91CD\u4E0A\u7535\u3001\u4E32\u53E3\u5230\u4E86\u76EE\u6807\u9636\u6BB5\uFF08BROM \u7684 ROM: usb download handler \u6216 Linux shell\uFF09\u540E\uFF0C\u91CD\u5F00 OpenOCD + gdb \u5E76\u9A8C\u8BC1\u3002"),
    {
      kind: "action",
      id: `recover-detach-${item.id}`,
      label: "detach \u6E05\u7406",
      intent: "danger",
      confirm: { title: `\u62D4\u4E0B\u8C03\u8BD5\u5668 ${item.title || item.id}\uFF1F`, body: "\u7ED3\u675F gdb/tmux \u4F1A\u8BDD\uFF0C\u505C\u6389\u7AEF\u53E3\u4E0A\u7684 OpenOCD \u5E76\u7B49\u5F85\u7AEF\u53E3\u91CA\u653E\uFF0C\u5220\u9664\u63A5\u7EBF\u8BB0\u5F55\u3002", action: "\u62D4\u4E0B" },
      run: async () => {
        const done = await call("POST", "api/jtag/detach", { debugger: item.id });
        refresh();
        const cleanup = done.cleanup;
        if (!cleanup || cleanup.ok) return { message: cleanup ? `\u5DF2\u62D4\u4E0B\u5E76\u6E05\u5E72\u51C0\uFF08\u7ED3\u675F ${cleanup.killed.length} \u4E2A\u8FDB\u7A0B\uFF09` : "\u5DF2\u62D4\u4E0B" };
        throw new Error(`\u5DF2\u62D4\u4E0B\uFF0C\u4F46\u6CA1\u6E05\u5E72\u51C0\uFF1A${cleanup.failures.join("\uFF1B") || "\u7AEF\u53E3/\u8FDB\u7A0B\u4ECD\u88AB\u5360\u7528"}`);
      }
    }
  ];
}
function profilesBody(item) {
  const load = (profile) => ({
    kind: "action",
    id: `profile-${profile.name}`,
    label: `\u52A0\u8F7D ${profile.name}`,
    intent: "neutral",
    extra: { panel: "jtag-debugger.panel", veil: `\u6B63\u5728\u52A0\u8F7D profile ${profile.name}\u2026` },
    run: async () => {
      const done = await call("POST", "api/jtag/settings", { debugger: item.id, profile: profile.name, verify: true });
      refresh();
      if (done.reset && done.reset.ok === false) throw new Error(`\u91CD\u5F00\u5931\u8D25\uFF1A${done.reset.note ?? ""}`);
      return { message: done.verify ? `${profile.name}\uFF1A${done.verify.note}` : `\u5DF2\u52A0\u8F7D profile ${profile.name}` };
    }
  });
  const saveForm = {
    kind: "form",
    submitLabel: "\u4FDD\u5B58\u4E3A profile",
    fields: [
      { kind: "text", id: "name", label: "profile \u540D\u5B57", placeholder: "\u4F8B\u5982 my-k3-boot", required: true },
      choice("scenario", "\u573A\u666F", scenarioOptions(), item.settings?.scenario?.id ?? ""),
      choice("topology", "\u62D3\u6251", topologyOptions(), item.settings?.topology.name ?? ""),
      { kind: "text", id: "timeout", label: "\u547D\u4EE4\u8D85\u65F6\uFF08\u79D2\uFF09", placeholder: String(item.settings?.gdb.commandTimeoutSec ?? "") },
      { kind: "text", id: "cfg", label: "OpenOCD \u914D\u7F6E\u6587\u4EF6\uFF08-f\uFF09", initial: item.settings?.openocd.cfgFiles[0] ?? "" }
    ],
    submit: {
      kind: "action",
      id: `profile-save-${item.id}`,
      label: "\u4FDD\u5B58\u4E3A profile",
      intent: "neutral",
      run: async (values) => {
        const name = String(values.name || "").trim();
        if (!name) throw new Error("\u5148\u7ED9 profile \u8D77\u4E2A\u540D\u5B57");
        const fields = extractOverrideFields(normalizeValues(values));
        delete fields.profile;
        await call("POST", "api/jtag/profiles", { name, ...fields });
        await fetchProfiles();
        return { message: `\u5DF2\u4FDD\u5B58 profile ${name}` };
      }
    }
  };
  return [{
    kind: "list",
    items: profiles.map((profile) => ({
      key: profile.name,
      title: `${profile.name}${profile.builtin ? "\uFF08\u5185\u7F6E\uFF09" : ""}`,
      description: [profile.scenario, profile.topology, profile.timeoutSec !== void 0 ? `\u8D85\u65F6 ${profile.timeoutSec}s` : "", profile.cfg, profile.log].filter(Boolean).join(" \xB7 ") || profile.about || "\u6CBF\u7528\u4E3B\u673A\u8BBE\u7F6E",
      actions: [load(profile)]
    }))
  }, saveForm];
}
async function fetchProfiles() {
  try {
    const answer = await call("GET", "api/jtag/profiles");
    profiles = answer.profiles || [];
  } catch {
  }
}
async function fetchSnapshots(id) {
  try {
    const answer = await call("GET", `api/jtag/snapshots?debugger=${encodeURIComponent(id)}`);
    snapshotsSaved = answer.snapshots || [];
    return snapshotsSaved;
  } catch {
    return [];
  }
}
function dumpBody(item) {
  const dumpForm = {
    kind: "form",
    submitLabel: "\u5206\u6BB5 dump",
    note: "\u6309 --segment \u5B57\u8282\u5206\u6BB5\u8BFB\uFF08\u9ED8\u8BA4 256\uFF09\uFF0C\u9047\u5230\u771F\u5B9E\u9519\u8BEF\uFF08\u975E benign access-size \u566A\u58F0\uFF09\u7ACB\u5373\u505C\u6B62\u5E76\u4FDD\u7559\u5DF2\u8BFB\u90E8\u5206\uFF1B\u53EF\u540C\u65F6\u5B58\u4E3A\u547D\u540D\u5FEB\u7167\u3002",
    fields: [
      { kind: "text", id: "start", label: "\u8D77\u59CB\u5730\u5740", placeholder: "0xd428285c", required: true },
      { kind: "text", id: "length", label: "\u957F\u5EA6\uFF08\u5B57\u8282\uFF09", placeholder: "256", required: true },
      { kind: "text", id: "segment", label: "\u6BCF\u6BB5\u5B57\u8282\uFF08\u9ED8\u8BA4 256\uFF09", placeholder: "256" },
      { kind: "text", id: "name", label: "\u5B58\u4E3A\u5FEB\u7167\u540D\uFF08\u53EF\u9009\uFF09", placeholder: "gpio-before" }
    ],
    submit: {
      kind: "action",
      id: `dump-${item.id}`,
      label: "\u5206\u6BB5 dump",
      intent: "neutral",
      extra: { panel: "jtag-debugger.panel", veil: "\u6B63\u5728\u5206\u6BB5 dump\u2026" },
      run: async (values) => {
        const start = String(values.start || "").trim(), length = String(values.length || "").trim();
        if (!start || !length) throw new Error("\u8981\u586B\u8D77\u59CB\u5730\u5740\u548C\u957F\u5EA6");
        const done = await call("POST", "api/jtag/dump", {
          debugger: item.id,
          start,
          length,
          ...String(values.segment || "").trim() ? { segmentBytes: String(values.segment).trim() } : {},
          ...String(values.name || "").trim() ? { name: String(values.name).trim() } : {}
        });
        refresh();
        if (done.saved) await fetchSnapshots(item.id);
        if (!done.ok) throw new Error(`dump \u505C\u5728 ${done.stoppedAt ?? "?"}\uFF1A${done.error ?? "\u8BFB\u5931\u8D25"}\uFF08\u5DF2\u8BFB ${done.bytesRead}/${done.length} \u5B57\u8282\uFF09`);
        return { message: `dump \u5B8C\u6210\uFF1A${done.segments.length} \u6BB5\uFF0C${done.bytesRead}/${done.length} \u5B57\u8282${done.filteredBenign ? `\uFF0C\u8FC7\u6EE4 ${done.filteredBenign} \u884C\u826F\u6027\u566A\u58F0` : ""}${done.saved ? `\uFF1B\u5DF2\u4FDD\u5B58\u5FEB\u7167 ${done.saved}` : ""}` };
      }
    }
  };
  const snapAction = (name, op, label, confirm) => ({
    kind: "action",
    id: `${op}-${name}`,
    label,
    intent: op === "delete" ? "danger" : "neutral",
    ...confirm ? { confirm: { title: `${label}\uFF1F`, body: confirm, action: label } } : {},
    run: async () => {
      if (op === "delete") {
        await call("POST", "api/jtag/snapshots/delete", { debugger: item.id, name });
        refresh();
        await fetchSnapshots(item.id);
        return { message: `\u5DF2\u5220\u9664\u5FEB\u7167 ${name}` };
      }
      if (op === "save-regs") {
        await call("POST", "api/jtag/snapshots", { debugger: item.id, name });
        refresh();
        await fetchSnapshots(item.id);
        return { message: `\u5BC4\u5B58\u5668\u5FEB\u7167\u5DF2\u4FDD\u5B58\u4E3A ${name}` };
      }
      return { message: "" };
    }
  });
  const local = snapshotsSaved.filter((snap) => snap.debugger === item.id);
  const list = local.length ? [{
    kind: "table",
    columns: [{ key: "n", title: "\u5FEB\u7167" }, { key: "k", title: "\u7C7B\u578B" }, { key: "t", title: "\u65F6\u95F4" }, { key: "d", title: "\u5BFC\u51FA" }],
    rows: local.map((snap) => ({
      key: snap.name,
      cells: {
        n: { code: snap.name },
        k: snap.kind === "dump" ? "\u5185\u5B58 dump" : "\u5BC4\u5B58\u5668",
        t: snap.createdAt.slice(0, 19).replace("T", " "),
        d: [
          { link: "txt", href: `api/jtag/snapshots/export?debugger=${encodeURIComponent(item.id)}&name=${encodeURIComponent(snap.name)}&format=txt` },
          " \xB7 ",
          { link: "zip", href: `api/jtag/snapshots/export?debugger=${encodeURIComponent(item.id)}&name=${encodeURIComponent(snap.name)}&format=zip` }
        ]
      },
      actions: [snapAction(snap.name, "compare", "\u5BF9\u6BD4")]
    }))
  }] : [text("\u8FD8\u6CA1\u6709\u547D\u540D\u5FEB\u7167\uFF1Adump \u65F6\u586B\u5FEB\u7167\u540D\uFF0C\u6216\u4FDD\u5B58\u5F53\u524D\u5BC4\u5B58\u5668\u3002", "neutral")];
  const saveRegsForm = {
    kind: "form",
    submitLabel: "\u4FDD\u5B58\u5F53\u524D\u5BC4\u5B58\u5668\u4E3A\u5FEB\u7167",
    fields: [{ kind: "text", id: "name", label: "\u5FEB\u7167\u540D", placeholder: "before-reset", required: true }],
    submit: {
      kind: "action",
      id: `snap-regs-${item.id}`,
      label: "\u4FDD\u5B58\u5F53\u524D\u5BC4\u5B58\u5668\u4E3A\u5FEB\u7167",
      intent: "neutral",
      run: async (values) => {
        const name = String(values.name || "").trim();
        if (!name) throw new Error("\u5148\u586B\u5FEB\u7167\u540D");
        await call("POST", "api/jtag/snapshots", { debugger: item.id, name });
        refresh();
        await fetchSnapshots(item.id);
        return { message: `\u5BC4\u5B58\u5668\u5FEB\u7167\u5DF2\u4FDD\u5B58\u4E3A ${name}` };
      }
    }
  };
  return [dumpForm, ...list, saveRegsForm];
}
function logsBody(item) {
  const base = `api/jtag/logs?debugger=${encodeURIComponent(item.id)}`;
  return [
    { kind: "text", text: [
      { link: "\u4E0B\u8F7D OpenOCD \u65E5\u5FD7\uFF08txt\uFF09", href: `${base}&kind=openocd&format=txt` },
      " \xB7 ",
      { link: "zip", href: `${base}&kind=openocd&format=zip` },
      " \xB7 ",
      { link: "\u4E0B\u8F7D gdb \u65E5\u5FD7\uFF08txt\uFF09", href: `${base}&kind=gdb&format=txt` },
      " \xB7 ",
      { link: "zip", href: `${base}&kind=gdb&format=zip` }
    ] },
    { kind: "details", summary: "OpenOCD \u65E5\u5FD7\uFF08\u5B9E\u65F6\uFF09", load: async () => [logView(item.id)] }
  ];
}
function wizardForm(item, boards, here) {
  return {
    kind: "form",
    submitLabel: "\u6807\u8BB0\u63A5\u4E0A",
    note: "\u6B65\u9AA4\uFF1A\u9009\u677F\u5B50\u4E0E\u62D3\u6251/\u573A\u666F \u2192 \u786E\u8BA4 cfg/\u65E5\u5FD7 \u2192 \u786E\u8BA4\u4E0A\u7535\u72B6\u6001 \u2192 \u63A5\u4E0A\u5E76\u91CD\u5F00 OpenOCD\u3001\u9A8C\u8BC1 examination \u4E0E gdb \u8FDE\u63A5\u3002\u5931\u8D25\u65F6\u4F1A\u663E\u793A\u65E5\u5FD7\u7247\u6BB5\u5E76\u53EF\u91CD\u5F00 / \u786E\u8BA4\u5DF2\u65AD\u7535\u91CD\u4E0A\u7535 / detach \u6E05\u7406\u3002",
    fields: [
      {
        kind: "choice",
        id: "board",
        label: "\u63A5\u5728\u54EA\u5757\u677F\u5B50\uFF08\u63A2\u9488 / \u677F\u5B50\uFF09",
        initial: here && boards.includes(here) ? here : void 0,
        options: (here && boards.includes(here) ? [here, ...boards.filter((name) => name !== here)] : boards).map((name) => ({ value: name, label: name }))
      },
      { kind: "text", id: "purpose", label: "\u7528\u9014", placeholder: "\u770B\u542F\u52A8\u6D41\u7A0B / \u8C03\u5185\u6838 panic\u2026" },
      { kind: "text", id: "profile", label: "\u52A0\u8F7D profile\uFF08\u53EF\u9009\uFF09", placeholder: profiles.map((profile) => profile.name).join(" / ") },
      choice("scenario", "\u573A\u666F", scenarioOptions(), ""),
      choice("topology", "\u62D3\u6251\uFF081x1/2x2/4x4/\u81EA\u5B9A\u4E49\uFF09", topologyOptions(), ""),
      { kind: "text", id: "clusters", label: "\u81EA\u5B9A\u4E49\u62D3\u6251\uFF1ACLUSTERS", placeholder: "\u4F8B\u5982 0 1" },
      { kind: "text", id: "coreids", label: "\u81EA\u5B9A\u4E49\u62D3\u6251\uFF1ACLUSTERx_COREIDS", placeholder: "\u4F8B\u5982 0 1;0 1 2 3" },
      { kind: "text", id: "cfg", label: "\u786E\u8BA4 OpenOCD \u914D\u7F6E\uFF08-f\uFF09", placeholder: item.settings?.openocd.cfgFiles[0] ?? "/opt/jtag/run/k3.cfg" },
      { kind: "text", id: "log", label: "\u786E\u8BA4 OpenOCD \u65E5\u5FD7\u8DEF\u5F84", placeholder: item.settings?.openocd.logPath ?? "" },
      { kind: "text", id: "timeout", label: "\u547D\u4EE4\u8D85\u65F6\uFF08\u79D2\uFF0C\u53EF\u7559\u7A7A\uFF09", placeholder: String(item.settings?.gdb.commandTimeoutSec ?? "") },
      choice("power", "\u4E0A\u7535\u72B6\u6001", [
        { value: "powered", label: "\u5DF2\u4E0A\u7535\u5230\u76EE\u6807\u9636\u6BB5\uFF08BROM / U-Boot / Linux\uFF09" },
        { value: "need-restart", label: "\u9700\u8981\u91CD\u542F/\u65AD\u7535\u91CD\u4E0A\u7535\uFF08\u5148\u4E0A\u7535\uFF0C\u6211\u786E\u8BA4\u540E\u518D\u7EE7\u7EED\uFF09" }
      ], "powered"),
      { kind: "switch", id: "running", label: "\u8FDE\u4E0A\u540E\u8BA9\u76EE\u6807\u7EE7\u7EED\u8FD0\u884C\uFF08\u91CA\u653E halt\uFF1B\u4E32\u53E3/boardlab boot \u9700\u8981\uFF09", initial: true }
    ],
    submit: {
      kind: "action",
      id: `attach-${item.id}`,
      label: "\u6807\u8BB0\u63A5\u4E0A",
      intent: "primary",
      extra: { panel: "jtag-debugger.panel", veil: "\u6B63\u5728\u63A5\u4E0A\uFF1A\u91CD\u5F00 OpenOCD \u4E0E gdb \u5E76\u9A8C\u8BC1\u2026" },
      run: async (values) => {
        const board = String(values.board || "");
        if (!board) throw new Error("\u5148\u9009\u4E00\u5757\u677F\u5B50");
        if (String(values.power || "powered") === "need-restart") throw new Error("\u8BF7\u5148\u7ED9\u677F\u5B50\u65AD\u7535\u91CD\u4E0A\u7535\u3001\u7B49\u4E32\u53E3\u5230\u76EE\u6807\u9636\u6BB5\uFF08BROM / U-Boot / Linux shell\uFF09\uFF0C\u518D\u70B9\u300C\u6807\u8BB0\u63A5\u4E0A\u300D");
        const fields = extractOverrideFields(normalizeValues(values));
        delete fields.running;
        await call("POST", "api/jtag/attach", { debugger: item.id, board, purpose: String(values.purpose || "JTAG \u8C03\u8BD5") });
        if (Object.keys(fields).length) await call("POST", "api/jtag/settings", { debugger: item.id, ...fields, verify: false });
        const running = values.running === true || values.running === "true";
        const done = await call("POST", "api/jtag/attach/verify", { debugger: item.id, verify: true, running });
        refresh();
        if (done.reset && done.reset.ok === false) throw new Error(`\u542F\u52A8 OpenOCD \u5931\u8D25\uFF1A${done.reset.note ?? ""}${done.reset.logTail ? `
OpenOCD \u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.reset.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
        if (done.verify && !done.verify.ok) throw new Error(`\u9A8C\u8BC1\u5931\u8D25\uFF1A${done.verify.note}${done.verify.logTail ? `
OpenOCD \u65E5\u5FD7\u5C3E\u90E8\uFF1A
${done.verify.logTail.split("\n").slice(-6).join("\n")}` : ""}`);
        if (done.running && !done.running.ok) throw new Error(`\u5DF2\u8FDE\u4E0A\u4F46\u76EE\u6807\u6CA1\u8DD1\u8D77\u6765\uFF1A${done.running.note}`);
        const tail = done.running?.ok || done.reset?.running ? "\uFF1B\u76EE\u6807\u5DF2\u5728\u8FD0\u884C" : running ? "" : "\uFF1B\u76EE\u6807\u505C\u5728 halted\uFF0C\u8981\u8DD1\u4E32\u53E3/boardlab boot \u5148\u70B9\u300C\u7EE7\u7EED\u8FD0\u884C\u300D";
        refresh();
        await fetchSnapshots(item.id);
        return { message: `\u5DF2\u6807\u8BB0\uFF1A${item.title || item.id} \u63A5\u5728 ${board}${done.verify ? `\uFF1B${done.verify.note}` : ""}${tail}` };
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
        // Current mode and actual OpenOCD/gdb settings (#128/#129): shown before attaching too (the wizard carries the
        // same fields), so a person sees what OpenOCD will run and can switch it.
        ...item.settings && !attached ? [{ kind: "details", summary: "\u5F53\u524D\u914D\u7F6E\u4E0E\u573A\u666F\uFF08\u63A5\u4E0A\u524D\u53EF\u5148\u5207\u6362\uFF09", load: async () => settingsBody(item) }] : [],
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
        // Attach/reset leaves the target halted; serial and boardlab boot then fail with a protocol error. Say so where
        // the target state is shown, with the one action that really resumes it (feedback #132/#134).
        // The continue button itself goes in the attached actions row below, where 重开调试 and 拔下 live.
        ...attached && haltedOf(item, snap) ? [text(HALTED_HINT(item.title || item.id), "warn")] : [],
        // OpenOCD's own log: the errors a page needs to explain "tap-disabled", "scan chain all ones" are only in it.
        // Collapsed, so the window stays readable; it is read only while it is open.
        ...attached ? [{ kind: "details", summary: "OpenOCD \u65E5\u5FD7\uFF08\u5F00\u7740\u7684\u8C03\u8BD5\u5668\u81EA\u5DF1\u6253\u5370\u7684\uFF09", load: async () => [logView(item.id)] }] : [],
        ...attached && item.settings ? [{ kind: "details", summary: "\u5F53\u524D\u6A21\u5F0F\u4E0E OpenOCD \u5B9E\u9645\u8BBE\u7F6E", load: async () => settingsBody(item) }] : [],
        attached ? {
          kind: "actions",
          actions: [
            ...haltedOf(item, snap) ? [continueAction(item)] : [],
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
        } : wizardForm(item, boards, here),
        // Attached: recovery buttons (restart / confirm power cycle / detach cleanup), profiles, segmented dump and
        // named snapshots, and log links. Kept after the actions and in collapsed sections so the manager stays short.
        ...attached ? [
          { kind: "details", summary: "\u6062\u590D\uFF1A\u91CD\u5F00 OpenOCD + gdb / \u6211\u5DF2\u65AD\u7535\u91CD\u4E0A\u7535 / detach \u6E05\u7406", load: async () => [{ kind: "actions", actions: recoveryActions(item) }] },
          { kind: "details", summary: "\u573A\u666F profile\uFF08\u4FDD\u5B58 / \u52A0\u8F7D\uFF09", load: async () => profilesBody(item) },
          { kind: "details", summary: "\u5185\u5B58 dump \u4E0E\u547D\u540D\u5FEB\u7167", load: async () => dumpBody(item) },
          { kind: "details", summary: "\u65E5\u5FD7\u4E0B\u8F7D\uFF08OpenOCD / gdb\uFF0Ctxt / zip\uFF09", load: async () => logsBody(item) }
        ] : []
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
