import { expect, test } from "bun:test";
import { Children, isValidElement, type ReactNode } from "react";
import { AppView } from "@/cli/app/AppView";
import { TerminalSession } from "@/cli/app/terminal-session";
import { ApprovalSwitch } from "@/cli/components/ApprovalSwitch";
import { InlineQuestionApproval } from "@/cli/components/InlineQuestionApproval";
import { MemfsTreeViewer } from "@/cli/components/MemfsTreeViewer";

function count(node: ReactNode, component: unknown): number {
  return Children.toArray(node).reduce<number>(
    (total, child) =>
      isValidElement<{ children?: ReactNode }>(child)
        ? total +
          (child.type === component ? 1 : 0) +
          count(child.props.children, component)
        : total,
    0,
  );
}

function contains(node: ReactNode, component: unknown): boolean {
  return count(node, component) > 0;
}

function testView() {
  const store = new TerminalSession(() => {
    throw new Error("View test has no transport");
  });
  type View = Parameters<typeof AppView>[0];
  const view: Partial<View> = {
    state: store.snapshot(),
    store,
    input: {} as View["input"],
    liveItems: [],
    loadingState: "ready",
  };
  return view as View;
}

test("memory yields to approvals and user questions, then resumes", () => {
  const view = testView();
  view.state = { ...view.state, memory: { agentId: "agent", entries: [] } };
  expect(contains(AppView(view), MemfsTreeViewer)).toBe(true);
  const approval = { name: "Write", input: {}, resolve: () => {} };
  const approving = AppView({
    ...view,
    approval,
    currentApproval: { toolName: "Write", toolCallId: "c", toolArgs: "{}" },
  });
  expect(contains(approving, ApprovalSwitch)).toBe(true);
  expect(contains(approving, MemfsTreeViewer)).toBe(false);
  const asking = AppView({
    ...view,
    state: {
      ...view.state,
      question: { toolCallId: "q", questions: [] } as never,
    },
  });
  expect(contains(asking, InlineQuestionApproval)).toBe(true);
  expect(contains(asking, MemfsTreeViewer)).toBe(false);
  expect(contains(AppView(view), MemfsTreeViewer)).toBe(true);
});

test("a nested script approval renders once below the live tool call that requested it", () => {
  const approval = {
    name: "Write",
    input: { file_path: "a.txt", content: "a" },
    context: { toolCallId: "nested" },
    resolve: () => {},
  };
  const view = {
    ...testView(),
    pendingIds: new Set<string>(),
    precomputedDiffs: new Map(),
    approval,
    currentApproval: {
      toolName: "Write",
      toolCallId: "nested",
      toolArgs: JSON.stringify(approval.input),
    },
    liveItems: [
      {
        kind: "tool_call",
        id: "code",
        toolCallId: "code",
        name: "CodeMode",
        phase: "running",
      },
    ],
  } as Parameters<typeof AppView>[0];
  expect(count(AppView(view), ApprovalSwitch)).toBe(1);
  const inline = AppView({
    ...view,
    liveItems: [
      {
        kind: "tool_call",
        id: "write",
        toolCallId: "nested",
        name: "Write",
        phase: "ready",
      },
    ],
  });
  expect(count(inline, ApprovalSwitch)).toBe(1);
});
