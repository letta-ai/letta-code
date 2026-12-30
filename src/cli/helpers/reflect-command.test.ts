import { expect, test } from "bun:test";
import { parseReflectCommandArgs } from "./reflect-command";

test.each(["5abc", "3.5", "9007199254740992", '"" 5'])(
  "rejects an invalid recent count %s",
  (value) => {
    expect(() =>
      parseReflectCommandArgs(`/reflect --recent ${value}`),
    ).toThrow();
  },
);

test("empty quotes do not end a multiword instruction", () => {
  expect(
    parseReflectCommandArgs('/reflect --recent 5 -i "" keep going'),
  ).toEqual({
    kind: "recent",
    limit: 5,
    instruction: "keep going",
  });
});
