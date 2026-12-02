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

test.each([undefined, "false"])(
  "offers a Letta subagent after a sign-in failure with flag %s",
  (flag) => {
    const error = formatRemoteStartupError(
      "antigravity",
      "workstation",
      "not_signed_in",
      { LETTA_EXTERNAL_AGENT_HARNESS_ONLY: flag },
    );
    expect(error).toContain(
      "Sign in there, or run a Letta subagent on that computer instead.",
    );
  },
);

test.each(["1", "true"])(
  "offers another supported harness after a sign-in failure with flag %s",
  (flag) => {
    const error = formatRemoteStartupError(
      "antigravity",
      "workstation",
      "not_signed_in",
      { LETTA_EXTERNAL_AGENT_HARNESS_ONLY: flag },
    );
    expect(error).toContain(
      "Ask the user to sign in there, or use another supported harness on that computer instead.",
    );
    expect(error).not.toContain("run a Letta subagent");
  },
);
