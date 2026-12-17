import {
  isMemfsOptOutCreateTags,
  MEMFS_DISABLED_TAG,
} from "@/agent/agent-tags";
import type { CliParsedValues } from "@/cli/args";
import { parseCsvListFlag } from "@/cli/flag-utils";

export function resolveHeadlessMemfsPolicy(
  values: CliParsedValues,
  isSubagent: boolean,
  localMemfs: boolean,
) {
  const isFreshStatelessSubagent = isSubagent && Boolean(values["new-agent"]);
  const requestedTags = parseCsvListFlag(values.tags);
  const tags =
    localMemfs && values["new-agent"] && values["no-memfs"]
      ? [...(requestedTags ?? []), MEMFS_DISABLED_TAG]
      : requestedTags;
  const isStatelessSession = Boolean(
    values.stateless || values.ephemeral || isFreshStatelessSubagent,
  );
  return {
    tags,
    isFreshStatelessSubagent,
    isStatelessSession,
    createsLocalMemory: Boolean(
      localMemfs &&
        values["new-agent"] &&
        !isStatelessSession &&
        !isMemfsOptOutCreateTags(tags),
    ),
  };
}
