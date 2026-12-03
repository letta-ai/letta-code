import { expect, spyOn, test } from "bun:test";
import type { Backend } from "@/backend";
import { runMessagesSubcommand } from "./messages";

for (const action of ["search", "list"]) {
  test(`messages ${action} fits notification-heavy results inline in compact mode`, async () => {
    const payload = "x".repeat(3_600);
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `message-${index}`,
      message_id: `message-${index}`,
      message_type: "user_message",
      content:
        index === 0
          ? [
              {
                type: "text",
                text: `Recall answer: 42\n<task-notification><summary>Task completed</summary><result>${payload}</result></task-notification>`,
              },
              { type: "image", data: payload },
            ]
          : [
              {
                type: "text",
                text: `<task-notification><summary>Task completed</summary><result>${payload}</result></task-notification>`,
              },
            ],
    }));
    const deps: NonNullable<Parameters<typeof runMessagesSubcommand>[1]> = {
      initializeSettings: async () => {},
      searchMessagesForBackend: async <T>() => rows as T,
      getBackend: () =>
        ({
          capabilities: { localModelCatalog: true },
          listConversationMessages: async () => rows,
        }) as unknown as Backend,
    };
    const args = [action, "--conversation", "example", "--limit", "25"];
    if (action === "search") args.push("--query", "Recall");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await runMessagesSubcommand(args, deps)).toBe(0);
      const raw = log.mock.calls[0]?.[0];
      expect(Buffer.byteLength(raw)).toBeGreaterThan(94_000);
      expect(raw).toContain(payload);
      expect(await runMessagesSubcommand([...args, "--compact"], deps)).toBe(0);
      const compact = log.mock.calls[1]?.[0];
      expect(Buffer.byteLength(compact)).toBeLessThan(5_000);
      expect(compact).not.toContain(payload);
      expect(JSON.parse(compact)).toHaveLength(25);
      expect(JSON.parse(compact)[0]).toMatchObject({
        id: "message-0",
        message_id: "message-0",
        content: "Recall answer: 42\nTask completed",
      });
    } finally {
      log.mockRestore();
    }
  });
}
