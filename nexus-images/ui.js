// nexus-images/ui.ts
import { action, call, events, job, notice, stream, text } from "boardlab/ui";
var cacheEntries = [];
var cacheLoaded = false;
var listening = false;
async function loadCache() {
  const answer = await call("GET", "api/nexus-images/autocache/cache");
  cacheEntries = answer.entries;
  cacheLoaded = true;
  return cacheEntries;
}
var bytes = (n) => n === null || n === void 0 ? "?" : n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GiB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : n >= 1024 ? `${Math.round(n / 1024)} KiB` : `${n} B`;
var stateWord = (rule) => !rule.state.lastStatus ? "\u8FD8\u6CA1\u68C0\u67E5" : rule.state.lastStatus === "cached" ? `\u5DF2\u7F13\u5B58 ${rule.state.lastCachedVersion ?? ""}` : rule.state.lastStatus === "no-update" ? "\u6CA1\u6709\u66F4\u65B0" : "\u4E0A\u6B21\u5931\u8D25";
function listen() {
  if (listening) return;
  listening = true;
  events().listen({ names: ["changed"], event: (name) => {
    if (name === "changed" || name === "module-alerts") void loadCache().catch(() => {
    });
  }, back: () => {
    void loadCache().catch(() => {
    });
  } });
}
var ui = {
  module: "nexus-images",
  own: (state) => state["nexus-images"] ?? {},
  views(_state, context) {
    listen();
    const data = context.own?.autocache ?? null;
    if (!cacheLoaded) void loadCache().catch(() => {
    });
    const entries = cacheEntries;
    if (!data) return [{
      id: "nexus-autocache",
      slot: "settings",
      title: "Nexus \u81EA\u52A8\u7F13\u5B58",
      order: 25,
      body: [text("\u8BFB\u53D6\u4E2D\u2026"), { kind: "actions", actions: [action("reload", "\u91CD\u65B0\u8BFB\u53D6", async () => {
        await loadCache();
        return "\u91CD\u65B0\u8BFB\u4E86\u81EA\u52A8\u7F13\u5B58\u7F13\u5B58\u5217\u8868\uFF1B\u9875\u9762\u72B6\u6001\u4F1A\u5728\u4E0B\u4E00\u6B21\u66F4\u65B0\u65F6\u5237\u65B0";
      })] }]
    }];
    const body = [
      text("\u6BCF\u5929\u5B9A\u65F6\u68C0\u67E5\u89C4\u5219\u91CC\u6709\u6CA1\u6709\u66F4\u65B0\u7684\u955C\u50CF\uFF1A\u6709\u5C31\u4E0B\u8F7D\u5230\u672C\u673A\uFF0C\u5E76\u653E\u5230\u677F\u5361\u4E3B\u673A\u7684\u5237\u673A\u5305\u7F13\u5B58\u91CC\uFF0C\u5237\u673A\u65F6\u4E0D\u7528\u518D\u4E0B\u8F7D\u3002\u9ED8\u8BA4\u5173\u95ED\uFF1B\u6253\u5F00\u524D\u5148\u770B\u89C4\u5219\u548C\u5B58\u50A8\u4E0A\u9650\u3002"),
      ...data.problem ? [notice(`\u89C4\u5219\u6587\u4EF6\u6709\u95EE\u9898\uFF1A${data.problem}\u3002\u8FD9\u91CC\u4E0D\u4F1A\u81EA\u52A8\u7F13\u5B58\uFF0C\u4E5F\u4E0D\u4F1A\u8986\u76D6\u8FD9\u4E2A\u6587\u4EF6\uFF1B\u4FEE\u597D\u518D\u4FDD\u5B58\u3002`, "error")] : [],
      {
        kind: "facts",
        items: [
          { label: "\u5F00\u5173", value: data.enabled ? "\u5DF2\u5F00\u542F" : "\u5173\u95ED\uFF08\u9ED8\u8BA4\uFF09", tone: data.enabled ? "ok" : "neutral" },
          { label: "\u6BCF\u5929\u68C0\u67E5", value: `${data.schedule.time}\uFF08${data.schedule.timezone}\uFF09` },
          { label: "\u4E0B\u6B21\u68C0\u67E5", value: data.nextCheckAt ?? (data.enabled ? "\u7B49\u5B9A\u65F6\u5668" : "\u5173\u95ED\u65F6\u4E0D\u68C0\u67E5") },
          { label: "\u4E0A\u6B21\u68C0\u67E5", value: data.lastCheckAt ? `${data.lastCheckAt}${data.lastRun ? ` \xB7 ${data.lastRun.ok ? "\u6210\u529F" : "\u6709\u5931\u8D25"} \xB7 ${data.lastRun.message}` : ""}` : "\u8FD8\u6CA1\u68C0\u67E5\u8FC7", tone: data.lastRun && !data.lastRun.ok ? "error" : void 0 },
          { label: "\u672C\u673A\u7F13\u5B58", value: `${bytes(data.cache.used)} / \u4E0A\u9650 ${bytes(data.cache.maxBytes)}\uFF08${data.cache.entries} \u4E2A\uFF0C\u6BCF\u6761\u89C4\u5219\u7559\u6700\u8FD1 ${data.cache.keep} \u4E2A\uFF1B\u78C1\u76D8\u5269 ${bytes(data.cache.free)}\uFF0C\u4E0B\u9650 ${bytes(data.cache.minFreeBytes)}\uFF09` },
          { label: "\u89C4\u5219\u6587\u4EF6", value: [{ code: data.configPath }] }
        ]
      },
      {
        kind: "actions",
        actions: [
          action("toggle", data.enabled ? "\u5173\u95ED\u81EA\u52A8\u7F13\u5B58" : "\u6253\u5F00\u81EA\u52A8\u7F13\u5B58", async () => {
            const next = await call("POST", "api/nexus-images/autocache/enabled", { enabled: !data.enabled });
            return next.enabled ? `\u81EA\u52A8\u7F13\u5B58\u5DF2\u5F00\u542F\uFF0C\u4E0B\u6B21\u68C0\u67E5 ${next.nextCheckAt ?? "\u7B49\u4E0B\u6B21\u5B9A\u65F6"}` : "\u81EA\u52A8\u7F13\u5B58\u5DF2\u5173\u95ED";
          }, data.enabled ? {} : { intent: "primary" }),
          job("run-all", "\u73B0\u5728\u68C0\u67E5\u5E76\u7F13\u5B58\u6240\u6709\u89C4\u5219", async (_input, sink, signal) => {
            const answer = await stream("api/nexus-images/autocache/run", {}, sink, signal);
            await loadCache().catch(() => {
            });
            return answer.message;
          }, { intent: "primary", cancellable: true }),
          job("run-dry", "\u53EA\u68C0\u67E5\uFF08\u4E0D\u4E0B\u8F7D\uFF09", async (_input, sink, signal) => {
            const answer = await stream("api/nexus-images/autocache/run", { dryRun: true }, sink, signal);
            return answer.message;
          }, { cancellable: true })
        ]
      },
      {
        kind: "group",
        title: "\u89C4\u5219",
        status: data.rules.length ? { tone: "ok", text: `${data.rules.length} \u6761` } : { tone: "warn", text: "\u6CA1\u6709\u89C4\u5219" },
        body: [
          text("\u6BCF\u6761\u89C4\u5219\u76EF\u4F4F\u4E00\u4E2A\u5E02\u573A\u76EE\u5F55\u4E0B\u7684\u7248\u672C\u5B50\u76EE\u5F55\uFF08\u4F8B\u5982 v4.0.10\u3001v4.0.11\uFF09\uFF0Cmatch \u7528 * \u901A\u914D\u6216 re:\u6B63\u5219\u5339\u914D\u955C\u50CF\u8DEF\u5F84\uFF1B\u7F13\u5B58\u6210\u529F\u540E\u57FA\u7EBF\u987A\u5EF6\u5230\u8BE5\u7248\u672C\u3002"),
          {
            kind: "list",
            empty: "\u89C4\u5219\u6587\u4EF6\u91CC\u6CA1\u6709\u89C4\u5219",
            items: data.rules.map((rule) => ({
              key: rule.id,
              title: rule.title,
              description: [
                `${rule.market}:${rule.root || "/"}`,
                `match ${rule.match}`,
                rule.series ? `\u7CFB\u5217 ${rule.series}` : "",
                `\u57FA\u7EBF ${rule.baseline ?? "\uFF08\u65E0\uFF09"}`,
                rule.hosts?.length ? `\u76EE\u6807\u4E3B\u673A ${rule.hosts.join("\u3001")}` : "\u6240\u6709\u542F\u7528\u7684 boardctrl \u4E3B\u673A",
                rule.state.lastMessage ?? ""
              ].filter(Boolean).join(" \xB7 "),
              tag: rule.id,
              status: { tone: !rule.state.lastStatus ? "neutral" : rule.state.lastStatus === "error" ? "error" : rule.state.lastStatus === "cached" ? "ok" : "info", text: stateWord(rule) },
              actions: [
                action(`url-${rule.id}`, "\u67E5\u770B URL", async () => {
                  const answer = await call("GET", `api/nexus-images/autocache/rules/${encodeURIComponent(rule.id)}/url?refresh=1`);
                  return answer.url;
                }),
                action(`preview-${rule.id}`, "\u770B\u4E0B\u4E00\u4E2A\u7248\u672C", async () => {
                  const answer = await call("GET", `api/nexus-images/autocache/rules/${encodeURIComponent(rule.id)}?refresh=1`);
                  if (!answer.candidate) return `${rule.id}\uFF1A\u6CA1\u6709\u66F4\u65B0\uFF08\u57FA\u7EBF ${answer.baseline ?? "\u65E0"}\uFF09\uFF1A${answer.reason ?? ""}`;
                  return `${rule.id}\uFF1A${answer.update ? "\u6709\u66F4\u65B0" : "\u65E0\u66F4\u65B0"} \u2192 ${answer.candidate.version}\uFF08\u57FA\u7EBF ${answer.baseline ?? "\u65E0"}\uFF09${answer.candidate.path}\uFF0C${bytes(answer.candidate.size)}`;
                }),
                job(`run-${rule.id}`, "\u73B0\u5728\u7F13\u5B58\u8FD9\u4E2A\u89C4\u5219", async (_input, sink, signal) => {
                  const answer = await stream("api/nexus-images/autocache/run", { rule: rule.id }, sink, signal);
                  await loadCache().catch(() => {
                  });
                  return answer.message;
                }, { intent: "default", cancellable: true })
              ]
            }))
          }
        ]
      },
      {
        kind: "form",
        submitLabel: "\u4FDD\u5B58\u89C4\u5219\u6587\u4EF6",
        fields: [{ kind: "code", id: "yaml", label: "\u89C4\u5219\u6587\u4EF6\uFF08YAML\uFF09", initial: data.configYaml, rows: 20 }],
        note: "\u4FDD\u5B58\u524D\u4F1A\u6821\u9A8C\uFF1A\u5E02\u573A\u3001\u76EE\u5F55\u3001match\u3001\u7248\u672C\u53F7\u3001\u5B58\u50A8\u4E0A\u9650\u90FD\u8981\u5BF9\uFF1B\u5199\u574F\u4E86\u4E0D\u4F1A\u8986\u76D6\u539F\u6587\u4EF6\u3002\u4E5F\u53EF\u4EE5\u7528\u547D\u4EE4\u884C\u6216\u76F4\u63A5\u6539\u4E0A\u9762\u7684\u6587\u4EF6\u3002",
        submit: action("save-yaml", "\u4FDD\u5B58\u89C4\u5219", async (input) => {
          const next = await call("POST", "api/nexus-images/autocache/config", { yaml: String(input.yaml ?? "") });
          return `\u89C4\u5219\u6587\u4EF6\u5DF2\u4FDD\u5B58\uFF08${next.rules.length} \u6761\u89C4\u5219\uFF0C${next.enabled ? "\u5F00\u542F" : "\u5173\u95ED"}\uFF09`;
        }, { intent: "primary" })
      },
      {
        kind: "group",
        title: "\u672C\u673A\u7F13\u5B58",
        status: { tone: "neutral", text: bytes(data.cache.used) },
        body: [
          text([{ muted: `\u76EE\u5F55 ${data.cache.root}\uFF08\u72EC\u7ACB\u4E8E files.maxBytes\uFF09` }]),
          {
            kind: "list",
            empty: cacheLoaded ? "\u8FD8\u6CA1\u6709\u7F13\u5B58\u7684\u955C\u50CF" : "\u8BFB\u53D6\u4E2D\u2026",
            items: entries.map((entry) => ({
              key: `${entry.ruleId}:${entry.sha256}`,
              title: entry.name,
              description: `[${entry.ruleId}] v${entry.version} \xB7 ${bytes(entry.size)} \xB7 ${entry.pathInMarket} \xB7 \u4E0A\u6B21\u4F7F\u7528 ${entry.usedAt}`,
              actions: [action(`remove-${entry.ruleId}-${entry.sha256.slice(0, 8)}`, "\u5220\u6389", async () => {
                await call("POST", "api/nexus-images/autocache/cache/remove", { rule: entry.ruleId, sha256: entry.sha256 });
                await loadCache();
                return "\u5220\u4E86\u8FD9\u4E2A\u672C\u673A\u7F13\u5B58\u6587\u4EF6";
              }, { intent: "danger", confirm: { title: `\u5220\u6389 ${entry.name}`, body: "\u53EA\u5220\u672C\u673A\u81EA\u52A8\u7F13\u5B58\u91CC\u7684\u8FD9\u4EFD\u6587\u4EF6\uFF1B\u4E3B\u673A\u4E0A\u7684\u526F\u672C\u548C\u5237\u673A\u4E0D\u53D7\u5F71\u54CD\u3002", action: "\u5220\u6389" } })]
            }))
          }
        ]
      }
    ];
    return [{
      id: "nexus-autocache",
      slot: "settings",
      title: "Nexus \u81EA\u52A8\u7F13\u5B58",
      order: 25,
      help: "nexus-images/autocache",
      status: data.problem ? { tone: "error", text: "\u89C4\u5219\u6587\u4EF6\u6709\u95EE\u9898" } : data.enabled ? { tone: "ok", text: "\u5DF2\u5F00\u542F" } : { tone: "neutral", text: "\u5173\u95ED" },
      body
    }];
  }
};
export {
  ui
};
