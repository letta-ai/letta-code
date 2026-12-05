#!/usr/bin/env node
import { tryRunBrokeredMcpCall } from "@/cli/subcommands/mcp-brokered-call";

const result = await tryRunBrokeredMcpCall(process.argv.slice(2), process.env);
if (result && "exitCode" in result) {
  process.channel?.unref();
  process.exitCode = result.exitCode;
} else {
  if (result) process.argv.splice(2, Infinity, ...result.argv);
  await import(new URL("../letta.js", import.meta.url).href);
}
