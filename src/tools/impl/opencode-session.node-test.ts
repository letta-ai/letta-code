import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  closeOpenCodeSessions,
  runOpenCodeTurn,
  sendOpenCodeMessage,
} from "./opencode-session";
import {
  openCodeTestModel,
  startOpenCodeTestProvider,
} from "./opencode-test-provider";

test(
  "Node resumes native OpenCode sessions across server restarts",
  { timeout: 180_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-node-"));
    const env = { ...process.env };
    for (const key of [
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "XDG_CACHE_HOME",
    ])
      env[key] = join(root, key);
    env.HOME = root;
    const provider = await startOpenCodeTestProvider();
    try {
      await writeFile(
        join(root, "opencode.json"),
        JSON.stringify(provider.config),
      );
      const first = await runOpenCodeTurn(
        {
          prompt:
            "Remember the word NODE_PROOF_681. Reply with exactly that word.",
          parentAgentId: "agent-test",
          cwd: root,
          model: openCodeTestModel,
        },
        env,
      );
      assert.equal(first.success, true, first.error);
      assert.match(first.report, /NODE_PROOF_681/);
      assert.ok(first.runtimeSessionId);
      assert.equal(first.totalTokens, 15);
      for (let i = 0; i < 2; i++) {
        await closeOpenCodeSessions();
        const receipt = await sendOpenCodeMessage(
          {
            sessionId: first.runtimeSessionId,
            prompt:
              "What was the word I asked you to remember? Reply with only that word.",
            parentAgentId: "agent-test",
            cwd: root,
          },
          env,
        );
        assert.equal(receipt.mode, "new_turn");
        const result = await receipt.completion;
        assert.equal(result?.success, true, result?.error);
        assert.equal(result?.runtimeSessionId, first.runtimeSessionId);
        assert.equal(result?.totalTokens, 15);
        assert.match(result?.report ?? "", /NODE_PROOF_681/);
      }
    } finally {
      await closeOpenCodeSessions();
      await provider.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
