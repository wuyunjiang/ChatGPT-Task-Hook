import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { dataDir, defaultModel, defaultReasoningEffort, runOutputDir } from "./config";
import type { ReasoningEffort, Run, RunStatus, Task, TaskDraft } from "../shared/types";

const tasksFile = path.join(dataDir, "tasks.json");
const runsFile = path.join(dataDir, "runs.json");

type PersistedData<T> = {
  items: T[];
};

const validReasoning = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

let writeChain = Promise.resolve();

async function ensureStorage() {
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(runOutputDir, { recursive: true });
}

async function readJson<T>(file: string, fallback: PersistedData<T>): Promise<PersistedData<T>> {
  await ensureStorage();
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as PersistedData<T>;
    return Array.isArray(parsed.items) ? parsed : fallback;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJson<T>(file: string, data: PersistedData<T>) {
  await ensureStorage();
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}

function withWriteLock<T>(operation: () => Promise<T>) {
  const next = writeChain.then(operation, operation);
  writeChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function nowIso() {
  return new Date().toISOString();
}

function generateId(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

export function createEmptyDraft(): TaskDraft {
  return {
    title: "新接口触发任务",
    prompt: "",
    status: "enabled",
    runTarget: "new",
    projectPath: "",
    targetThreadId: "",
    model: defaultModel,
    reasoningEffort: defaultReasoningEffort as ReasoningEffort,
    triggerSecret: ""
  };
}

export function normalizeTaskDraft(input: Partial<TaskDraft>): TaskDraft {
  const draft = createEmptyDraft();
  const title = typeof input.title === "string" ? input.title.trim() : draft.title;
  const prompt = typeof input.prompt === "string" ? input.prompt : draft.prompt;
  const runTarget = input.runTarget === "existing" ? "existing" : "new";
  const reasoningEffort = validReasoning.has(String(input.reasoningEffort))
    ? (input.reasoningEffort as ReasoningEffort)
    : draft.reasoningEffort;

  return {
    title: title || draft.title,
    prompt,
    status: input.status === "paused" ? "paused" : "enabled",
    runTarget,
    projectPath: typeof input.projectPath === "string" ? input.projectPath.trim() : "",
    targetThreadId: typeof input.targetThreadId === "string" ? input.targetThreadId.trim() : "",
    model: typeof input.model === "string" && input.model.trim() ? input.model.trim() : draft.model,
    reasoningEffort,
    triggerSecret: typeof input.triggerSecret === "string" ? input.triggerSecret.trim() : ""
  };
}

export async function listTasks() {
  const data = await readJson<Task>(tasksFile, { items: [] });
  return data.items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getTask(id: string) {
  const tasks = await listTasks();
  return tasks.find((task) => task.id === id) ?? null;
}

export async function createTask(input: Partial<TaskDraft>) {
  return withWriteLock(async () => {
    const data = await readJson<Task>(tasksFile, { items: [] });
    const draft = normalizeTaskDraft(input);
    const timestamp = nowIso();
    const task: Task = {
      id: generateId("task"),
      ...draft,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastRunAt: null,
      lastStatus: null,
      lastDurationMs: null,
      runCount: 0
    };
    data.items.push(task);
    await writeJson(tasksFile, data);
    return task;
  });
}

export async function updateTask(id: string, input: Partial<TaskDraft>) {
  return withWriteLock(async () => {
    const data = await readJson<Task>(tasksFile, { items: [] });
    const index = data.items.findIndex((task) => task.id === id);
    if (index === -1) return null;
    const existing = data.items[index];
    const draft = normalizeTaskDraft({ ...existing, ...input });
    const next: Task = {
      ...existing,
      ...draft,
      updatedAt: nowIso()
    };
    data.items[index] = next;
    await writeJson(tasksFile, data);
    return next;
  });
}

export async function deleteTask(id: string) {
  return withWriteLock(async () => {
    const data = await readJson<Task>(tasksFile, { items: [] });
    const next = data.items.filter((task) => task.id !== id);
    if (next.length === data.items.length) return false;
    const runs = await readJson<Run>(runsFile, { items: [] });
    await writeJson(runsFile, { items: runs.items.filter((run) => run.taskId !== id) });
    await writeJson(tasksFile, { items: next });
    return true;
  });
}

export async function listRuns(taskId?: string) {
  const data = await readJson<Run>(runsFile, { items: [] });
  const items = taskId ? data.items.filter((run) => run.taskId === taskId) : data.items;
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createRun(input: Omit<Run, "id" | "createdAt" | "updatedAt">) {
  return withWriteLock(async () => {
    const data = await readJson<Run>(runsFile, { items: [] });
    const timestamp = nowIso();
    const run: Run = {
      id: generateId("run"),
      ...input,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    data.items.push(run);
    await writeJson(runsFile, data);
    return run;
  });
}

export async function updateRun(id: string, input: Partial<Run>) {
  return withWriteLock(async () => {
    const data = await readJson<Run>(runsFile, { items: [] });
    const index = data.items.findIndex((run) => run.id === id);
    if (index === -1) return null;
    const next = {
      ...data.items[index],
      ...input,
      updatedAt: nowIso()
    };
    data.items[index] = next;
    await writeJson(runsFile, data);
    return next;
  });
}

export async function updateTaskAfterRun(taskId: string, status: RunStatus, durationMs: number | null) {
  return withWriteLock(async () => {
    const data = await readJson<Task>(tasksFile, { items: [] });
    const index = data.items.findIndex((task) => task.id === taskId);
    if (index === -1) return null;
    const task = data.items[index];
    const next: Task = {
      ...task,
      updatedAt: nowIso(),
      lastRunAt: nowIso(),
      lastStatus: status,
      lastDurationMs: durationMs,
      runCount: task.runCount + 1
    };
    data.items[index] = next;
    await writeJson(tasksFile, data);
    return next;
  });
}
