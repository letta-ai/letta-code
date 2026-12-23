import { expect, test } from "bun:test";
import { markdownToTelegramHtml } from "./message-channel-formatting";

test("Telegram blockquotes keep their code and links", () => {
  expect(
    markdownToTelegramHtml(
      "Outside `first`\n> Try `a < b`\n> See [docs](https://example.com)",
    ),
  ).toBe(
    'Outside <code>first</code>\n<blockquote>Try <code>a &lt; b</code>\nSee <a href="https://example.com">docs</a></blockquote>',
  );
});

test("Telegram quotes still escape text and format emphasis", () => {
  expect(markdownToTelegramHtml("> **A** & B")).toBe(
    "<blockquote><b>A</b> &amp; B</blockquote>",
  );
});
