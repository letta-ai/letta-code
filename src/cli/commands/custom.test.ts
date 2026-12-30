import { expect, test } from "bun:test";
import { expandBashCommands, substituteArguments } from "./custom";

test("command arguments are substituted once and keep literal dollars", () => {
  const args = "$2 $1 $$ $& $` $' $ARGUMENTS";
  expect(
    substituteArguments("[$ARGUMENTS] $1 $2 $3 $4 $5 $6 $7 ($9)", args),
  ).toBe(`[${args}] ${args} ()`);
});

test.skipIf(process.platform === "win32")(
  "inline command output keeps literal dollars",
  async () => {
    expect(
      await expandBashCommands("before !`printf '%s' '$& $$ $1'` after"),
    ).toBe("before $& $$ $1 after");
  },
);
