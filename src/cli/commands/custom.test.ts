import { expect, test } from "bun:test";
import { substituteArguments } from "./custom";

test("custom commands preserve dollar sequences in arguments", () => {
  const args = "$& $$ $' $`";
  expect(substituteArguments("Show $ARGUMENTS.", args)).toBe(`Show ${args}.`);
  expect(substituteArguments("$1 and $2", args)).toBe("$& and $$");
});

test("positional placeholders only expand in the original template", () => {
  expect(substituteArguments("$1 / $ARGUMENTS", "$2 value")).toBe(
    "$2 / $2 value",
  );
});

test("custom commands still support repeated and missing arguments", () => {
  expect(substituteArguments("$2:$1:$2:$9", "one  two")).toBe("two:one:two:");
});
