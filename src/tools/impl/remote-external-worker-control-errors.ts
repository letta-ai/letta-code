import {
  ComputerResolutionError,
  WorkerSandboxExpiredError,
} from "@/backend/api/environments";
import { getErrorMessage as errorMessage } from "@/utils/error";
import {
  CLAUDE_INTERRUPT_ACK_TIMEOUT_ERROR,
  CLAUDE_TURN_START_TIMEOUT_ERROR,
} from "./claude-steer-timeouts";
import {
  RemoteFollowUpSocketClosedError,
  RemoteFollowUpTimeoutError,
} from "./remote-follow-up-retry";

export class OutdatedRemoteWorkerError extends Error {}
export function classifyRemoteExternalWorkerControlError(
  error: unknown,
): string {
  if (error instanceof WorkerSandboxExpiredError) return "sandbox_expired";
  if (error instanceof ComputerResolutionError) {
    return error.code === "computer_offline" ||
      error.code === "computer_paused" ||
      error.code === "computer_not_found"
      ? error.code
      : "other";
  }
  if (error instanceof OutdatedRemoteWorkerError) return "outdated_computer";
  if (error instanceof RemoteFollowUpTimeoutError) return "steer_timeout";
  if (error instanceof RemoteFollowUpSocketClosedError) return "socket_closed";
  const message = errorMessage(error);
  if (/no active turn to steer/i.test(message)) return "turn_ended";
  if (message === "App-server socket closed") return "socket_closed";
  if (
    message === CLAUDE_TURN_START_TIMEOUT_ERROR ||
    message === CLAUDE_INTERRUPT_ACK_TIMEOUT_ERROR
  )
    return "worker_busy";
  if (
    /^Computer ".*" is offline(?:\.|$)/.test(message) ||
    message.startsWith("Timed out waiting for cloud sandbox ")
  )
    return "computer_offline";
  if (/^Computer ".*" is paused(?:\.|$)/.test(message))
    return "computer_paused";
  if (/^Computer ".*" not found(?:\.|$)/.test(message))
    return "computer_not_found";
  if (/^Subagent .* was not found on this computer$/.test(message))
    return "subagent_not_found";
  if (message === "Subagent does not belong to this conversation")
    return "subagent_not_owned";
  if (
    /^.* is running an older Letta Code that can't steer Claude Code subagents remotely\./.test(
      message,
    )
  )
    return "outdated_computer";
  if (message.startsWith("App-server WebSocket failed to open:"))
    return "connect_failed";
  return "other";
}
