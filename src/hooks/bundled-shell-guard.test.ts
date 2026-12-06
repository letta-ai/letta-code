import { expect, test } from "bun:test";
import { join } from "node:path";

test.skipIf(
  process.platform === "win32" || !Bun.which("bash") || !Bun.which("jq"),
)("the bundled shell guard rejects requests without a Bash command", () => {
  const script = join(process.cwd(), "hooks", "block-rm-rf.sh");
  const result = Bun.spawnSync(["bash", script], {
    stdin: Buffer.from('{"tool_name":"Bash","tool_input":{}}'),
    stderr: "pipe",
  });

  expect(result.exitCode).toBe(2);
});
