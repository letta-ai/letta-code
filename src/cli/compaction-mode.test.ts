import { expect, test } from "bun:test";
import { buildCreateAgentRequest } from "@/agent/create-agent-request";
import { parseStartupCliArgs } from "@/cli/args";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";

setupRuntimeModelCatalogFixture();

test("headless creation keeps backend defaults and lets CLI override the environment", async () => {
  const restore = isolateAmbientLettaTestEnv();
  try {
    const args = ["-p", "hello", "--new-agent"];
    const create = () =>
      buildCreateAgentRequest({ model: "sonnet-4.6", system: "Test" });
    parseStartupCliArgs(args);
    const initial = await create();
    expect(initial.compaction_settings).toEqual({ model: initial.model });
    process.env.LETTA_COMPACTION_MODE = "self_compact_sliding_window";
    parseStartupCliArgs(args);
    expect((await create()).compaction_settings.mode).toBe(
      "self_compact_sliding_window",
    );
    parseStartupCliArgs([...args, "--compaction-mode=self_compact_all"]);
    expect((await create()).compaction_settings).toEqual({
      model: initial.model,
      mode: "self_compact_all",
    });
    expect(() =>
      parseStartupCliArgs([...args, "--worker-compaction-mode", "bad"]),
    ).toThrow("--worker-compaction-mode");
    process.env.LETTA_COMPACTION_MODE = "bad";
    expect(() => parseStartupCliArgs(args)).toThrow("LETTA_COMPACTION_MODE");
  } finally {
    restore();
  }
});
