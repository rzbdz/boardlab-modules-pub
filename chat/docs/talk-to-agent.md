# talk to the agent while it works

The `chat` module keeps a person and an agent in one quick conversation without either of them leaving the page.

An agent that wants to be interruptible keeps a background process open:

```sh
boardlab chat --poll --session <name> &
```

It blocks while the conversation is quiet and prints what the person says as soon as they say it. The agent answers
with `boardlab chat --reply "…" --session <name>` between steps. The window is the page's 对话 panel: it carries the
conversation, says whether an agent is listening, and shows what each side wrote (Markdown: inline code, bold, links,
fenced blocks).

Nothing is stored: the conversation lives in the running boardd, ends when the person closes it or the process stops,
and is gone when boardd restarts. Keep it to what helps someone decide something now.
