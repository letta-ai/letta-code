import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { listenForGatewayCommands } from "./gateway-command-input";

test("gateway commands retain UTF-8 characters split across input chunks", () => {
  const input = new PassThrough();
  const lines: string[] = [];
  const listener = listenForGatewayCommands((line) => lines.push(line), input);
  try {
    const command = JSON.stringify({
      requestId: "one",
      command: { text: "你好🌿" },
    });
    const bytes = Buffer.from(command);
    const split = bytes.indexOf("你") + 1;
    input.write(bytes.subarray(0, split));
    expect(lines).toEqual([]);
    input.write(bytes.subarray(split, bytes.indexOf("🌿") + 2));
    input.write(bytes.subarray(bytes.indexOf("🌿") + 2));
    input.write("\r\nnext\n");
    expect(lines).toEqual([command, "next"]);
  } finally {
    listener.close();
    input.destroy();
  }
});
