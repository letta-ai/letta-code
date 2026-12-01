import { expect, spyOn, test } from "bun:test";
import { Writable } from "node:stream";
import { render } from "ink";
import { settingsManager } from "@/settings-manager";
import { AgentInfoBar } from "./AgentInfoBar";

test.each([
  [false, "max"],
  [true, "xhigh"],
] as const)(
  "renders xhigh with distinct max = %p",
  (hasDistinctMaxTier, label) => {
    let output = "";
    const stdout = Object.assign(
      new Writable({
        write(chunk, _encoding, callback) {
          output += chunk.toString();
          callback();
        },
      }),
      { columns: 100, rows: 30 },
    ) as Writable & NodeJS.WriteStream;
    const pinLookup = spyOn(settingsManager, "isAgentPinned").mockReturnValue(
      false,
    );
    const instance = render(
      <AgentInfoBar
        agentId="agent-test"
        agentName="Test"
        currentModel="Test model"
        currentReasoningEffort="xhigh"
        hasDistinctMaxTier={hasDistinctMaxTier}
      />,
      { stdout, debug: true, patchConsole: false, exitOnCtrlC: false },
    );
    try {
      expect(output).toContain(`Test model (${label})`);
    } finally {
      instance.unmount();
      instance.cleanup();
      pinLookup.mockRestore();
    }
  },
);
