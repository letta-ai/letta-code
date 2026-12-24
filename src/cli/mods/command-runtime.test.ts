import { expect, test } from "bun:test";
import { parseModCommandArgv } from "./command-runtime";

test("empty quotes preserve argument positions without splitting adjacent text", () => {
  expect(parseModCommandArgv(`""  a''b '' "two words" ""`)).toEqual([
    "",
    "ab",
    "",
    "two words",
    "",
  ]);
});
