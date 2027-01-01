import { Box, Text } from "ink";
import { sessionDiff } from "@/cli/helpers/session-diff";
import type { DiffPreview } from "@/types/protocol_v2";
import { AdvancedDiffRenderer } from "./AdvancedDiffRenderer";

export function SessionDiff({
  preview,
  showFilename = true,
}: {
  preview: DiffPreview;
  showFilename?: boolean;
}) {
  if (preview.mode !== "advanced")
    return (
      <Text>
        {preview.fileName}: {preview.reason}
      </Text>
    );
  return (
    <Box flexDirection="column">
      {showFilename && <Text bold>{preview.fileName}</Text>}
      <AdvancedDiffRenderer
        kind="write"
        filePath={preview.fileName}
        content=""
        showHeader={false}
        precomputed={sessionDiff(preview)}
      />
    </Box>
  );
}
