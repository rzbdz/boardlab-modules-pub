// nyaterm/ui.ts
import { labsView } from "boardlab/ui";
var ui = {
  module: "nyaterm",
  views(state) {
    return [labsView(state, {
      module: "nyaterm",
      title: "nyaterm \u4E32\u53E3",
      help: "nyaterm",
      order: 30,
      summary: "\u5F00\u7740 nyaterm \u7684\u673A\u5668\uFF1A\u628A\u5B83\u7684\u4E32\u53E3\u5171\u4EAB\u51FA\u6765\uFF0C\u677F\u5B50\u6309\u4E32\u53E3\u767B\u8BB0\u3002",
      intro: "\u4E00\u53F0\u5F00\u7740 nyaterm \u7684\u673A\u5668\u5C31\u662F\u4E00\u6761\u4E32\u53E3\u6865\uFF1A\u586B\u5B83\u7684\u5171\u4EAB\u5730\u5740\u548C\u4EE4\u724C\uFF0C\u5B83\u7684\u4E32\u53E3\u968F\u540E\u6309\u4E32\u53E3\u767B\u8BB0\u6210\u677F\u5B50\uFF08\u5728\u300C\u53D1\u73B0\u677F\u5B50\u300D\u91CC\uFF09\u3002",
      add: { label: "\u6DFB\u52A0 nyaterm" }
    })];
  }
};
export {
  ui
};
