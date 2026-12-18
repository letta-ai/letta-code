import { expect, test } from "bun:test";
import { projectTaskTodos } from "@/cli/helpers/task-tool-transcript";

test("projects historical task changes and treats server lists as authoritative", () => {
  const tasks = projectTaskTodos([
    {
      id: "create",
      name: "TaskCreate",
      argsText: '{"subject":"Draft"}',
      resultText: '{"taskId":"t1"}',
    },
    {
      id: "update",
      name: "TaskUpdate",
      argsText: '{"taskId":"t1","status":"completed"}',
      resultText: '{"taskId":"t1"}',
    },
    {
      id: "failed",
      name: "TaskUpdate",
      resultOk: false,
      resultText: '{"taskId":"t1","status":"deleted"}',
    },
    {
      id: "get",
      name: "TaskGet",
      resultText:
        '{"message":"{\\"taskId\\":\\"t2\\",\\"subject\\":\\"Review\\"}"}',
    },
    {
      id: "delete",
      name: "TaskUpdate",
      resultText: '{"taskId":"t1","status":"deleted"}',
    },
    { id: "list", name: "TaskList", resultText: '{"tasks":[]}' },
  ]);
  expect(tasks.get("create")).toEqual([
    { id: "t1", content: "Draft", status: "pending" },
  ]);
  expect(tasks.get("update")).toEqual([
    { id: "t1", content: "Draft", status: "completed" },
  ]);
  expect(tasks.has("failed")).toBe(false);
  expect(tasks.get("get")?.map(({ id }) => id)).toEqual(["t1", "t2"]);
  expect(tasks.get("delete")).toEqual([
    { id: "t2", content: "Review", status: "pending" },
  ]);
  expect(tasks.get("list")).toEqual([]);
});
