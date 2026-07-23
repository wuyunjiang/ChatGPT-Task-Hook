export type TaskStatus = "enabled" | "paused";

export type RunTarget = "new" | "existing";

export type RunStatus = "queued" | "running" | "succeeded" | "failed";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export type Task = {
  id: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  runTarget: RunTarget;
  projectPath: string;
  targetThreadId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  triggerSecret: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: RunStatus | null;
  lastDurationMs: number | null;
  runCount: number;
};

export type TaskDraft = {
  title: string;
  prompt: string;
  status: TaskStatus;
  runTarget: RunTarget;
  projectPath: string;
  targetThreadId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  triggerSecret: string;
};

export type Run = {
  id: string;
  taskId: string;
  status: RunStatus;
  source: "api" | "manual";
  payload: unknown;
  commandPreview: string;
  threadId: string | null;
  turnId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  signal: string | null;
  output: string;
  error: string;
  finalMessage: string;
  createdAt: string;
  updatedAt: string;
};

export type CodexModel = {
  slug: string;
  displayName: string;
  description: string;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: string[];
};

export type CodexProject = {
  id: string;
  name: string;
  path: string;
};

export type CodexThread = {
  id: string;
  title: string;
  updatedAt: string;
  projectId: string | null;
  projectPath: string;
};

export type CodexMeta = {
  version: string;
  loginStatus: string;
  executable: string;
  defaultModel: string;
  defaultReasoningEffort: string;
  models: CodexModel[];
  projects: CodexProject[];
  threads: CodexThread[];
  selectedProjectId: string | null;
};

export type ApiError = {
  error: string;
};
