import { applyCommitTrailer } from "./commit-trailer";
import { defineTool, type ToolAssets } from "./define-tool";
import ApplyPatchDescription from "./descriptions/ApplyPatch.md";
import AskUserQuestionDescription from "./descriptions/AskUserQuestion.md";
import BashDescription from "./descriptions/Bash.md";
import CodeModeDescription from "./descriptions/CodeMode.md";
import DispatchDescription from "./descriptions/Dispatch.md";
import EditDescription from "./descriptions/Edit.md";
import EnterWorktreeDescription from "./descriptions/EnterWorktree.md";
import ExecCommandDescription from "./descriptions/ExecCommand.md";
import ExitWorktreeDescription from "./descriptions/ExitWorktree.md";
import GlobDescription from "./descriptions/Glob.md";
import GrepDescription from "./descriptions/Grep.md";
import ListAgentsDescription from "./descriptions/ListAgents.md";
import ListSubagentsDescription from "./descriptions/ListSubagents.md";
import LSDescription from "./descriptions/LS.md";
import MemoryDescription from "./descriptions/Memory.md";
import MonitorDescription from "./descriptions/Monitor.md";
import ReadDescription from "./descriptions/Read.md";
import ReadArtifactFileDescription from "./descriptions/ReadArtifactFile.md";
import ReadLSPDescription from "./descriptions/ReadLSP.md";
import SendAgentMessageDescription from "./descriptions/SendAgentMessage.md";
import SetWorkingDirectoryDescription from "./descriptions/SetWorkingDirectory.md";
import SkillDescription from "./descriptions/Skill.md";
import TaskDescription from "./descriptions/Task.md";
import TaskCreateDescription from "./descriptions/TaskCreate.md";
import TaskGetDescription from "./descriptions/TaskGet.md";
import TaskListDescription from "./descriptions/TaskList.md";
import TaskStopDescription from "./descriptions/TaskStop.md";
import TaskUpdateDescription from "./descriptions/TaskUpdate.md";
import UpdatePlanDescription from "./descriptions/UpdatePlan.md";
import ViewImageDescription from "./descriptions/ViewImage.md";
import WakeDescription from "./descriptions/Wake.md";
import WatchPRDescription from "./descriptions/WatchPR.md";
import WorkflowDescription from "./descriptions/Workflow.md";
import WriteDescription from "./descriptions/Write.md";
import WriteArtifactFileDescription from "./descriptions/WriteArtifactFile.md";
import WriteStdinDescription from "./descriptions/WriteStdin.md";
import { apply_patch } from "./impl/apply-patch";
import { read_artifact_file, write_artifact_file } from "./impl/artifact-files";
import { ask_user_question_async } from "./impl/ask-user-question";
import { bash } from "./impl/bash";
import { code_mode } from "./impl/code-mode";
import { dispatch } from "./impl/dispatch";
import { edit } from "./impl/edit";
import { enter_worktree } from "./impl/enter-worktree";
import { exec_command, write_stdin } from "./impl/exec-command";
import { exit_worktree } from "./impl/exit-worktree";
import { EXTERNAL_CODING_AGENT_TYPES } from "./impl/external-coding-agent";
import { glob } from "./impl/glob";
import { grep } from "./impl/grep";
import { list_agents } from "./impl/list-agents";
import { list_subagents } from "./impl/list-subagents";
import { ls } from "./impl/ls";
import { memory } from "./impl/memory";
import { monitor } from "./impl/monitor";
import { applyMonitorMaxTimeout } from "./impl/monitor-timeout";
import { read } from "./impl/read";
import { read_lsp } from "./impl/read-lsp";
import { send_agent_message } from "./impl/send-agent-message";
import { set_working_directory } from "./impl/set-working-directory";
import { skill } from "./impl/skill";
import { resolveSubagentComputer } from "./impl/subagent-computer";
import { task } from "./impl/task";
import { isExternalAgentHarnessOnly } from "./impl/task-agent-selection";
import { task_create } from "./impl/task-create";
import { task_get } from "./impl/task-get";
import { task_list } from "./impl/task-list";
import { task_stop } from "./impl/task-stop";
import { task_update } from "./impl/task-update";
import { update_plan } from "./impl/update-plan";
import { view_image } from "./impl/view-image";
import { wake } from "./impl/wake";
import { watch_pr } from "./impl/watch-pr";
import { workflow } from "./impl/workflow";
import { write } from "./impl/write";
import ApplyPatchSchema from "./schemas/ApplyPatch.json";
import AskUserQuestionSchema from "./schemas/AskUserQuestion.json";
import BashSchema from "./schemas/Bash.json";
import CodeModeSchema from "./schemas/CodeMode.json";
import DispatchSchema from "./schemas/Dispatch.json";
import EditSchema from "./schemas/Edit.json";
import EnterWorktreeSchema from "./schemas/EnterWorktree.json";
import ExecCommandSchema from "./schemas/ExecCommand.json";
import ExitWorktreeSchema from "./schemas/ExitWorktree.json";
import GlobSchema from "./schemas/Glob.json";
import GrepSchema from "./schemas/Grep.json";
import ListAgentsSchema from "./schemas/ListAgents.json";
import ListSubagentsSchema from "./schemas/ListSubagents.json";
import LSSchema from "./schemas/LS.json";
import MemorySchema from "./schemas/Memory.json";
import MonitorSchema from "./schemas/Monitor.json";
import ReadSchema from "./schemas/Read.json";
import ReadArtifactFileSchema from "./schemas/ReadArtifactFile.json";
import ReadLSPSchema from "./schemas/ReadLSP.json";
import SendAgentMessageSchema from "./schemas/SendAgentMessage.json";
import SetWorkingDirectorySchema from "./schemas/SetWorkingDirectory.json";
import SkillSchema from "./schemas/Skill.json";
import TaskSchema from "./schemas/Task.json";
import TaskCreateSchema from "./schemas/TaskCreate.json";
import TaskGetSchema from "./schemas/TaskGet.json";
import TaskListSchema from "./schemas/TaskList.json";
import TaskStopSchema from "./schemas/TaskStop.json";
import TaskUpdateSchema from "./schemas/TaskUpdate.json";
import UpdatePlanSchema from "./schemas/UpdatePlan.json";
import ViewImageSchema from "./schemas/ViewImage.json";
import WakeSchema from "./schemas/Wake.json";
import WatchPRSchema from "./schemas/WatchPR.json";
import WorkflowSchema from "./schemas/Workflow.json";
import WriteSchema from "./schemas/Write.json";
import WriteArtifactFileSchema from "./schemas/WriteArtifactFile.json";
import WriteStdinSchema from "./schemas/WriteStdin.json";

const WINDOWS_UNIFIED_EXEC_GUIDANCE = `Windows safety rules:
- Do not compose destructive filesystem commands across shells. Do not enumerate paths in PowerShell and then pass them to \`cmd /c\`, batch builtins, or another shell for deletion or moving. Use one shell end-to-end, prefer native PowerShell cmdlets such as \`Remove-Item\` / \`Move-Item\` with \`-LiteralPath\`, and avoid string-built shell commands for file operations.
- Before any recursive delete or move on Windows, verify the resolved absolute target paths stay within the intended workspace or explicitly named target directory. Never issue a recursive delete or move against a computed path if the final target has not been checked.
- When using \`Start-Process\` to launch a background helper or service, pass \`-WindowStyle Hidden\` unless the user explicitly asked for a visible interactive window. Use visible windows only for interactive tools the user needs to see or control.`;

const WINDOWS_BASH_EXECUTION_GUIDANCE = `Windows execution:
- Despite the tool name, on Windows this tool does not run commands through bash by default. It uses the native Windows shell launcher: PowerShell Core (\`pwsh\`) when available, then Windows PowerShell, then \`cmd.exe\` as fallback.
- Write commands using PowerShell-compatible syntax by default. POSIX/bash constructs such as heredocs, \`export VAR=...\`, and Unix-style shell quoting may not work unless you explicitly invoke a POSIX shell.

${WINDOWS_UNIFIED_EXEC_GUIDANCE}`;

export function buildBashDescriptionForPlatform(
  platform: NodeJS.Platform = process.platform,
): string {
  const baseDescription = applyCommitTrailer(BashDescription.trim());
  return platform === "win32"
    ? `${baseDescription}\n\n${WINDOWS_BASH_EXECUTION_GUIDANCE}`
    : baseDescription;
}

export function buildTaskSchema(env: NodeJS.ProcessEnv = process.env) {
  const { computer } = resolveSubagentComputer({
    requested: undefined,
    subagentType: "general-purpose",
    config: { fork: false, launchProfile: "default" },
    env,
  });
  const externalOnly = isExternalAgentHarnessOnly(env);
  const schema = externalOnly
    ? {
        ...TaskSchema,
        properties: {
          ...TaskSchema.properties,
          harness: {
            ...TaskSchema.properties.harness,
            enum: [...EXTERNAL_CODING_AGENT_TYPES],
            description:
              "The external harness that executes the task. It must be installed on the computer.",
          },
        },
      }
    : TaskSchema;
  if (!computer) return schema;

  const destination =
    computer.toLowerCase() === "cloud"
      ? "a fresh Cloud sandbox, where this machine's files are unavailable"
      : `the connected computer ${JSON.stringify(computer)}; unless that is this machine, this machine's files are unavailable there`;

  return {
    ...schema,
    properties: {
      ...schema.properties,
      computer: {
        ...TaskSchema.properties.computer,
        description: `Omitting computer sends subagents to ${destination}. Pass "local" to stay on this machine, "cloud" for a fresh Cloud sandbox, or a connected computer ID or name. Prefer a stable device ID or computer name; ephemeral connection IDs are also supported to pin a specific listener. Fails fast if the device is offline or does not support routing.`,
      },
    },
  };
}

function execCommandDescription(): string {
  const baseDescription = applyCommitTrailer(ExecCommandDescription.trim());
  return process.platform === "win32"
    ? `${baseDescription}\n\n${WINDOWS_UNIFIED_EXEC_GUIDANCE}`
    : baseDescription;
}

const toolDefinitions = {
  AskUserQuestionAsync: defineTool({
    schema: AskUserQuestionSchema,
    description: AskUserQuestionDescription.trim(),
    impl: ask_user_question_async,
  }),
  Bash: defineTool({
    schema: BashSchema,
    description: buildBashDescriptionForPlatform(),
    impl: bash,
  }),
  EnterWorktree: defineTool({
    schema: EnterWorktreeSchema,
    description: EnterWorktreeDescription.trim(),
    impl: enter_worktree,
  }),
  ExitWorktree: defineTool({
    schema: ExitWorktreeSchema,
    description: ExitWorktreeDescription.trim(),
    impl: exit_worktree,
  }),
  Edit: defineTool({
    schema: EditSchema,
    description: EditDescription.trim(),
    impl: edit,
  }),
  Glob: defineTool({
    schema: GlobSchema,
    description: GlobDescription.trim(),
    impl: glob,
  }),
  Grep: defineTool({
    schema: GrepSchema,
    description: GrepDescription.trim(),
    impl: grep,
  }),
  LS: defineTool({
    schema: LSSchema,
    description: LSDescription.trim(),
    impl: ls,
  }),
  TaskStop: defineTool({
    schema: TaskStopSchema,
    description: TaskStopDescription.trim(),
    impl: task_stop,
  }),
  Monitor: defineTool({
    schema: JSON.parse(
      applyMonitorMaxTimeout(JSON.stringify(MonitorSchema)),
    ) as typeof MonitorSchema,
    description: applyMonitorMaxTimeout(MonitorDescription.trim()),
    impl: monitor,
  }),
  WatchPR: defineTool({
    schema: WatchPRSchema,
    description: applyMonitorMaxTimeout(WatchPRDescription.trim()),
    impl: watch_pr,
  }),
  Read: defineTool({
    schema: ReadSchema,
    description: ReadDescription.trim(),
    impl: read,
  }),
  read_artifact_file: defineTool({
    schema: ReadArtifactFileSchema,
    description: ReadArtifactFileDescription.trim(),
    impl: read_artifact_file,
  }),
  ViewImage: defineTool({
    schema: ViewImageSchema,
    description: ViewImageDescription.trim(),
    impl: view_image,
  }),
  Wake: defineTool({
    schema: WakeSchema,
    description: WakeDescription.trim(),
    impl: wake,
  }),
  ReadLSP: defineTool({
    schema: ReadLSPSchema,
    description: ReadLSPDescription.trim(),
    impl: read_lsp,
  }),
  ListAgents: defineTool({
    schema: ListAgentsSchema,
    description: ListAgentsDescription.trim(),
    impl: list_agents,
  }),
  ListSubagents: defineTool({
    schema: ListSubagentsSchema,
    description: ListSubagentsDescription.trim(),
    impl: list_subagents,
  }),
  SendAgentMessage: defineTool({
    schema: SendAgentMessageSchema,
    description: SendAgentMessageDescription.trim(),
    impl: send_agent_message,
  }),
  SetWorkingDirectory: defineTool({
    schema: SetWorkingDirectorySchema,
    description: SetWorkingDirectoryDescription.trim(),
    impl: set_working_directory,
  }),
  Memory: defineTool({
    schema: MemorySchema,
    description: MemoryDescription.trim(),
    impl: memory,
  }),
  Skill: defineTool({
    schema: SkillSchema,
    description: SkillDescription.trim(),
    impl: skill,
  }),
  Dispatch: defineTool({
    schema: DispatchSchema,
    description: DispatchDescription.trim(),
    impl: dispatch,
  }),
  Task: defineTool({
    schema: buildTaskSchema(),
    description: TaskDescription.trim(),
    impl: task,
  }),
  TaskCreate: defineTool({
    schema: TaskCreateSchema,
    description: TaskCreateDescription.trim(),
    impl: task_create,
  }),
  TaskGet: defineTool({
    schema: TaskGetSchema,
    description: TaskGetDescription.trim(),
    impl: task_get,
  }),
  TaskList: defineTool({
    schema: TaskListSchema,
    description: TaskListDescription.trim(),
    impl: task_list,
  }),
  TaskUpdate: defineTool({
    schema: TaskUpdateSchema,
    description: TaskUpdateDescription.trim(),
    impl: task_update,
  }),
  CodeMode: defineTool({
    schema: CodeModeSchema,
    description: CodeModeDescription.trim(),
    impl: code_mode,
  }),
  Workflow: defineTool({
    schema: WorkflowSchema,
    description: WorkflowDescription.trim(),
    impl: workflow,
  }),
  Write: defineTool({
    schema: WriteSchema,
    description: WriteDescription.trim(),
    impl: write,
  }),
  write_artifact_file: defineTool({
    schema: WriteArtifactFileSchema,
    description: WriteArtifactFileDescription.trim(),
    impl: write_artifact_file,
  }),
  exec_command: defineTool({
    schema: ExecCommandSchema,
    description: execCommandDescription(),
    impl: exec_command,
  }),
  write_stdin: defineTool({
    schema: WriteStdinSchema,
    description: WriteStdinDescription.trim(),
    impl: write_stdin,
  }),
  ApplyPatch: defineTool({
    schema: ApplyPatchSchema,
    description: ApplyPatchDescription.trim(),
    impl: apply_patch,
  }),
  UpdatePlan: defineTool({
    schema: UpdatePlanSchema,
    description: UpdatePlanDescription.trim(),
    impl: update_plan,
  }),
} as const satisfies Record<string, ToolAssets>;

export type ToolName = keyof typeof toolDefinitions;

export const TOOL_DEFINITIONS: Record<ToolName, ToolAssets> = toolDefinitions;
