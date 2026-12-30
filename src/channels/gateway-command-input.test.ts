import { expect, test } from "bun:test";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { listenForGatewayCommands } from "./gateway-command-input";

test.each(["", "\n"])(
  "gateway commands preserve split UTF-8 with final delimiter %j",
  async (delimiter) => {
    const input = new PassThrough();
    const lines: string[] = [];
    const listener = listenForGatewayCommands(
      (line) => lines.push(line),
      input,
    );
    const ended = once(input, "end");
    for (const byte of Buffer.from(`café 🚀\r\nnext${delimiter}`)) {
      input.write(Buffer.from([byte]));
    }
    input.end();
    await ended;
    listener.close();
    expect(lines).toEqual(["café 🚀", "next"]);
  },
);
