import { expect, test } from "bun:test";
import { formatOutboundChannelMessage } from "./message-channel-formatting";

test("Telegram preserves quoted code and links with code in their labels", () => {
  const message = [
    "`outside`",
    "> Run `x < y` and [see `a & b`](https://example.com/?x=1&y=2)",
    "> ```ts",
    "> if (x > y) return;",
    "> ```",
    "[Use `z`](https://example.com)",
  ].join("\n");
  expect(formatOutboundChannelMessage("telegram", message)).toEqual({
    parseMode: "HTML",
    text: [
      "<code>outside</code>",
      '<blockquote>Run <code>x &lt; y</code> and <a href="https://example.com/?x=1&amp;y=2">see <code>a &amp; b</code></a>',
      "<pre>if (x &gt; y) return;</pre></blockquote>",
      '<a href="https://example.com">Use <code>z</code></a>',
    ].join("\n"),
  });
});
