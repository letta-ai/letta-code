import { describe, expect, test } from "bun:test";
import { parseWorkflowMeta } from "./meta.ts";

describe("parseWorkflowMeta", () => {
  test("rejects executable metadata even when it produces a valid description", () => {
    expect(() =>
      parseWorkflowMeta(
        `export const meta = { name: 'demo', description: (() => "computed")() }`,
      ),
    ).toThrow(/pure literal/);
  });

  test("rejects non-literal meta (variable reference)", () => {
    const script = `export const meta = { name: 'x', description: DESC }`;
    expect(() => parseWorkflowMeta(script)).toThrow(/pure literal/);
  });

  test("rejects non-literal meta (function call)", () => {
    const script = `export const meta = { name: 'x', description: makeDesc() }`;
    expect(() => parseWorkflowMeta(script)).toThrow(/pure literal/);
  });

  test.each([
    "// user's workflow\n",
    "// } ignored brace\n",
    "/* user's workflow */",
    "/* } ignored brace { */",
  ])("ignores comment syntax when locating the meta object: %s", (comment) => {
    const script = `export const meta = {
      name: 'find-bugs', ${comment}
      description: 'Review files',
      phases: [{ title: 'Review' }],
    };
    return 1;`;
    expect(parseWorkflowMeta(script)).toEqual({
      name: "find-bugs",
      description: "Review files",
      phases: [{ title: "Review" }],
    });
  });

  test.each(["\n", "\r", "\u2028", "\u2029"])(
    "ends line comments at JavaScript line terminator %j",
    (lineTerminator) => {
      const script = `export const meta = {name: 'find-bugs', // user's workflow${lineTerminator}description: 'Review files'};`;
      expect(parseWorkflowMeta(script).description).toBe("Review files");
    },
  );

  test("preserves comment delimiters inside strings", () => {
    const description = "user's // workflow /* } */";
    const script = `export const meta = {name: 'find-bugs', description: ${JSON.stringify(description)}};`;
    expect(parseWorkflowMeta(script).description).toBe(description);
  });
});
