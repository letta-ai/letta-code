import { expect, test } from "bun:test";
import { formatRemoteStartupError } from "./remote-external-coding-agent";

test.each([
  ["antigravity", "agy"],
  ["claude-code", "claude"],
  ["codex", "codex"],
  ["opencode", "opencode"],
] as const)(
  "names the %s executable on a remote launch failure",
  (type, cli) => {
    const error = formatRemoteStartupError(
      type,
      "workstation",
      "not_installed",
    );
    expect(error).toContain(`\`${cli}\``);
    expect(error).toContain("workstation");
    expect(error).toContain("restart the Letta listener");
  },
);

test("directs Cursor users to the Letta installation", () => {
  const error = formatRemoteStartupError(
    "cursor",
    "workstation",
    "not_installed",
  );
  expect(error).toContain("Check the Letta installation");
});

test("offers another supported harness after a sign-in failure", () => {
  expect(
    formatRemoteStartupError("antigravity", "workstation", "not_signed_in"),
  ).toContain(
    "Ask the user to sign in there or choose another supported harness on that computer.",
  );
});
