import { expect, test } from "bun:test";

import {
  collectMachineMetadata,
  type MachineMetadataSources,
} from "./machine-metadata";

function macSources(platformOutput: string): MachineMetadataSources {
  const outputs: Record<string, string> = {
    "/usr/bin/sw_vers -productVersion": "27.2.1\n",
    "/usr/sbin/ioreg -r -d 2 -c IOPlatformExpertDevice": platformOutput,
    "/usr/sbin/ioreg -r -d 1 -c IOAccelerator": [
      '    "model" = "Apple M3 Max"',
      '    "gpu-core-count" = 30',
      '    "model" = "External GPU"',
    ].join("\n"),
  };
  return {
    platform: "darwin",
    architecture: "arm64",
    cpu: "Apple M3 Max",
    memoryBytes: 32 * 1024 ** 3,
    read: async () => "",
    run: async (command, args) => {
      const output = outputs[[command, ...args].join(" ")];
      if (output === undefined) throw new Error("Command unavailable");
      return output;
    },
  };
}

test("collects the macOS product name, OS version, CPU and GPU models", async () => {
  const sources = macSources(
    '  | "model" = <"Mac15,10">\n  |   "product-name" = <"MacBook Pro\0">',
  );

  expect(await collectMachineMetadata(sources)).toMatchObject({
    osName: "macOS",
    osVersion: "27.2.1",
    model: "MacBook Pro",
    cpu: "Apple M3 Max",
    gpus: ["Apple M3 Max", "External GPU"],
  });
});

test("uses the hardware identifier when ioreg has no usable product name", async () => {
  const sources = macSources(
    '  "model" = <"Mac15,10">\n    "product-name" = <0000>',
  );

  expect((await collectMachineMetadata(sources)).model).toBe("Mac15,10");
});
