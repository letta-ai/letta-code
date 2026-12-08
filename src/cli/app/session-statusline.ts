import type { LettaCodeSession } from "@letta-ai/letta-agent-sdk";
import type { WireMessage } from "@/cli/app/terminal-snapshot";
import type { ExecuteCommandResponseMessage } from "@/types/task-control-protocol";
import type { StatuslinePanels } from "@/types/terminal-customizations";

export class SessionStatusline {
  private width?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private poll?: Promise<void>;
  private last?: string;

  constructor(
    private readonly session: () => LettaCodeSession | undefined,
    private readonly onChange: (panels?: StatuslinePanels) => void,
  ) {}

  resize(width?: number) {
    if (width === this.width) return;
    this.width = width;
    this.refresh();
  }

  refresh() {
    clearTimeout(this.timer);
    const width = this.width;
    const session = this.session();
    if (width === undefined || !session) {
      if (this.last !== undefined) {
        this.last = undefined;
        this.onChange();
      }
      return;
    }
    if (this.poll) return;

    this.poll = session
      .sendCommand<WireMessage<ExecuteCommandResponseMessage>>(
        {
          type: "execute_command",
          command_id: "statusline",
          statusline_width: width,
          runtime: {
            agent_id: session.agentId,
            conversation_id: session.conversationId,
          },
        },
        { responseType: "execute_command_response", timeoutMs: 5_000 },
      )
      .then((result) => {
        if (
          !result.success ||
          session !== this.session() ||
          width !== this.width
        )
          return;
        const serialized = JSON.stringify(result.statusline_panels);
        if (serialized === this.last) return;
        this.last = serialized;
        this.onChange(result.statusline_panels);
      })
      .catch(() => {})
      .finally(() => {
        this.poll = undefined;
        if (this.width !== undefined && this.session()) {
          const unchanged = session === this.session() && width === this.width;
          this.timer = setTimeout(() => this.refresh(), unchanged ? 1000 : 0);
          this.timer.unref?.();
        }
      });
  }
}
