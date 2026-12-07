// boardtoolset/ui.ts
import { job, stream, text } from "boardlab/ui";
var when = (iso) => new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
var ui = {
  module: "boardtoolset",
  own: (state) => state.boardtoolset ?? {},
  views(state, context) {
    const board = context.board ? state.boards.find((item) => item.name === context.board) : void 0;
    if (!board) return [];
    const own = context.own ?? {};
    const tools = own.tools ?? [];
    const last = (own.runs ?? []).find((run) => run.board === board.name) ?? null;
    const same = (title) => tools.filter((tool) => tool.title === title).length > 1;
    const body = [];
    if (!tools.length) {
      body.push(text("\u8FD8\u6CA1\u6709\u5DE5\u5177\u3002\u5DE5\u5177\u7531\u5404\u81EA\u7684\u6A21\u5757\u6CE8\u518C\u5230\u8FD9\u91CC\uFF08\u4E32\u53E3\u514D\u5BC6\u767B\u5F55\u3001\u8BFB\u82AF\u7247 DRO\u2026\u2026\uFF09\uFF1A\u88C5\u4E86\u63D0\u4F9B\u5DE5\u5177\u7684\u6A21\u5757\uFF0C\u5B83\u5C31\u4F1A\u51FA\u73B0\u5728\u8FD9\u91CC\u3002", "neutral"));
    } else {
      body.push({
        kind: "form",
        submitLabel: "\u8FD0\u884C",
        note: "\u5728\u677F\u5B50\u4E0A\u8DD1\u4E00\u4E2A\u5DE5\u5177\uFF1A\u8981\u5728\u677F\u5B50\u4E0A\u6253\u5B57\u6216\u52A0\u8F7D\u7A0B\u5E8F\u7684\u5DE5\u5177\u4F1A\u81EA\u5DF1\u62FF\u8FD9\u628A\u9501\uFF08\u7528\u5B8C\u653E\u56DE\uFF09\uFF0C\u53EA\u8BFB\u7684\u4E0D\u7528\u3002",
        fields: [{
          kind: "choice",
          id: "tool",
          label: "\u5DE5\u5177",
          options: [{ value: "", label: "\u9009\u62E9\u8981\u8FD0\u884C\u7684\u5DE5\u5177" }, ...tools.map((tool) => ({
            value: `${tool.module}/${tool.id}`,
            label: `${tool.title}${same(tool.title) ? `\uFF08${tool.module}\uFF09` : ""}${tool.locks ? "" : " \xB7 \u53EA\u8BFB"}`
          }))]
        }],
        submit: job("run", "\u8FD0\u884C", async (values, sink, signal) => {
          const name = String(values.tool ?? "");
          if (!name) throw new Error("\u5148\u9009\u4E00\u4E2A\u5DE5\u5177");
          const answer = await stream("api/boardtoolset/run", { board: board.name, tool: name }, sink, signal);
          return answer.message;
        })
      });
    }
    if (last) {
      body.push({
        kind: "details",
        summary: `\u4E0A\u6B21\uFF1A${last.title} \xB7 ${last.ok ? "\u6210\u529F" : "\u6CA1\u6709\u505A\u6210"}\uFF08${when(last.endedAt)} \u7531 ${last.actor}\uFF09`,
        load: async () => [text(last.lines.length ? last.lines.join("\n") : last.message || "\uFF08\u6CA1\u6709\u8F93\u51FA\uFF09", last.ok ? "neutral" : "warn")]
      });
    }
    return [{ id: "boardtoolset-board", slot: "board", title: "\u5DE5\u5177\u96C6", body }];
  }
};
export {
  ui
};
