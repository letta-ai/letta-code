import { expect, test } from "bun:test";
import { discoverCloudToolsConfig } from "./cloud-tools-config";

test("does not configure a server for denied discovery or an invalid cloud name", async () => {
  for (const response of [
    null,
    { serverName: "unsafe.name", instructions: "x", tools: [] },
  ]) {
    expect(
      await discoverCloudToolsConfig(
        {},
        { get: async () => null, post: async () => response },
      ),
    ).toBeNull();
  }
});
