import { expect, test } from "bun:test";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";

test("removes terminal control sequences from untrusted text", () => {
  const hostile =
    "ok\x1b[2J\x1b[H\x1b]0;owned\x07\x1b]8;;http://evil\x07link\x1b]8;;\x07\x1b_Gpayload\x1b\\\x9b31m\x07\x08end";
  const clean = sanitizeText(hostile);
  expect(
    ["\x1b", "\x07", "\x08", "\x9b"].some((control) => clean.includes(control)),
  ).toBe(false);
  expect(clean).toContain("ok");
  expect(clean).toContain("link");
  expect(clean).toContain("end");
});

test("keeps newlines, normalizes carriage returns and tabs, drops bidi overrides", () => {
  expect(sanitizeText("a\r\nb\rc\td‮e")).toBe("a\nb\nc  de");
});

test("single-line fields cannot inject extra rows", () => {
  expect(sanitizeLine("name\n\x1b[1A\x1b[2Kspoofed row")).toBe(
    "name spoofed row",
  );
});
