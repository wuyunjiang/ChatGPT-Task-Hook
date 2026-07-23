import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codexExecutable, defaultModel, defaultReasoningEffort } from "./config";
import type { CodexMeta, CodexModel, CodexProject, CodexThread } from "../shared/types";

const execFileAsync = promisify(execFile);
const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
const globalStateFile = path.join(codexHome, ".codex-global-state.json");
const sessionsDirectory = path.join(codexHome, "sessions");
let globalStateWriteChain = Promise.resolve();
let sessionFileCache: { expiresAt: number; filesByThreadId: Map<string, string> } | null = null;
const sessionCwdCache = new Map<string, string>();

type RawModel = {
  slug?: string;
  model?: string;
  display_name?: string;
  displayName?: string;
  description?: string;
  default_reasoning_level?: string;
  defaultReasoningEffort?: string;
  supported_reasoning_levels?: Array<{ effort?: string } | string>;
  supportedReasoningEfforts?: string[];
};

type RawLocalProject = {
  id?: string;
  name?: string;
  rootPaths?: string[];
};

type RawGlobalState = {
  "local-projects"?: Record<string, RawLocalProject>;
  "project-order"?: string[];
  "selected-project"?: { type?: string; projectId?: string };
  "thread-project-assignments"?: Record<string, {
    projectKind?: string;
    projectId?: string;
    cwd?: string;
    pendingCoreUpdate?: boolean;
  }>;
  "thread-workspace-root-hints"?: Record<string, string>;
};

type RawThreadIndexEntry = {
  id?: string;
  thread_name?: string;
  updated_at?: string;
};

type RawSessionMeta = {
  type?: string;
  payload?: {
    id?: string;
    cwd?: string;
  };
};

async function getSessionFiles() {
  if (sessionFileCache && sessionFileCache.expiresAt > Date.now()) return sessionFileCache.filesByThreadId;

  const filesByThreadId = new Map<string, string>();
  try {
    const entries = await fs.readdir(sessionsDirectory, { recursive: true });
    for (const entry of entries) {
      const match = path.basename(entry).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
      if (match) filesByThreadId.set(match[1], path.join(sessionsDirectory, entry));
    }
  } catch {
    // A missing sessions directory simply means there are no local tasks yet.
  }

  sessionFileCache = { expiresAt: Date.now() + 2_000, filesByThreadId };
  return filesByThreadId;
}

async function readSessionCwd(sessionFile: string) {
  const input = createReadStream(sessionFile, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const firstLine of lines) {
      const event = JSON.parse(firstLine) as RawSessionMeta;
      return event.type === "session_meta" && typeof event.payload?.cwd === "string" ? event.payload.cwd : "";
    }
    return "";
  } catch {
    return "";
  } finally {
    lines.close();
    input.destroy();
  }
}

async function readSessionCwds(threadIds: string[]) {
  const sessionFiles = await getSessionFiles();
  await Promise.all(threadIds.map(async (threadId) => {
    if (sessionCwdCache.has(threadId)) return;
    const sessionFile = sessionFiles.get(threadId);
    if (!sessionFile) return;
    const cwd = await readSessionCwd(sessionFile);
    if (cwd) sessionCwdCache.set(threadId, cwd);
  }));
  return sessionCwdCache;
}

async function safeExec(args: string[]) {
  try {
    const result = await execFileAsync(codexExecutable, args, { timeout: 8000 });
    return `${result.stdout}${result.stderr}`.trim();
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    return `${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || err.message;
  }
}

async function readModelsCache(): Promise<CodexModel[]> {
  const cacheFile = path.join(codexHome, "models_cache.json");
  try {
    const raw = await fs.readFile(cacheFile, "utf8");
    const parsed = JSON.parse(raw) as { models?: RawModel[] };
    return (parsed.models ?? [])
      .map((model) => {
        const slug = model.slug ?? model.model ?? "";
        const supported = model.supported_reasoning_levels ?? model.supportedReasoningEfforts ?? [];
        return {
          slug,
          displayName: model.display_name ?? model.displayName ?? slug,
          description: model.description ?? "",
          defaultReasoningEffort: model.default_reasoning_level ?? model.defaultReasoningEffort ?? defaultReasoningEffort,
          supportedReasoningEfforts: supported
            .map((entry) => (typeof entry === "string" ? entry : entry.effort ?? ""))
            .filter(Boolean)
        };
      })
      .filter((model) => model.slug);
  } catch {
    return [];
  }
}

async function readCodexWorkspace(): Promise<{
  projects: CodexProject[];
  threads: CodexThread[];
  selectedProjectId: string | null;
}> {
  try {
    const [stateRaw, indexRaw] = await Promise.all([
      fs.readFile(globalStateFile, "utf8"),
      fs.readFile(path.join(codexHome, "session_index.jsonl"), "utf8").catch(() => "")
    ]);
    const state = JSON.parse(stateRaw) as RawGlobalState;
    const localProjects = state["local-projects"] ?? {};
    const projectOrder = state["project-order"] ?? [];

    const unorderedProjects = Object.entries(localProjects)
      .map(([key, project]) => {
        const projectPath = project.rootPaths?.find(Boolean) ?? "";
        if (!projectPath) return null;
        return {
          id: project.id ?? key,
          name: project.name?.trim() || path.basename(projectPath),
          path: projectPath
        } satisfies CodexProject;
      })
      .filter((project): project is CodexProject => project !== null);

    const order = new Map(projectOrder.map((id, index) => [id, index]));
    const projects = unorderedProjects.sort((left, right) => {
      const leftOrder = order.get(left.id) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = order.get(right.id) ?? Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder || left.name.localeCompare(right.name, "zh-CN");
    });

    const assignments = state["thread-project-assignments"] ?? {};
    const workspaceHints = state["thread-workspace-root-hints"] ?? {};
    const latestById = new Map<string, RawThreadIndexEntry>();
    for (const line of indexRaw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as RawThreadIndexEntry;
        if (!entry.id) continue;
        const previous = latestById.get(entry.id);
        if (!previous || String(entry.updated_at ?? "").localeCompare(String(previous.updated_at ?? "")) >= 0) {
          latestById.set(entry.id, entry);
        }
      } catch {
        // A partially written index line should not hide the rest of the local workspace.
      }
    }

    const recentEntries = Array.from(latestById.values())
      .sort((left, right) => String(right.updated_at ?? "").localeCompare(String(left.updated_at ?? "")))
      .slice(0, 300);
    const sessionCwds = await readSessionCwds(recentEntries.flatMap((entry) => entry.id ? [entry.id] : []));

    const threads = recentEntries
      .map((entry) => {
        const assignment = assignments[entry.id!];
        const assignedProject = assignment?.projectId ? projects.find((item) => item.id === assignment.projectId) : undefined;
        const projectPath = assignment?.cwd ?? assignedProject?.path ?? workspaceHints[entry.id!] ?? sessionCwds.get(entry.id!) ?? "";
        const inferredProject = projectPath
          ? projects.find((item) => path.resolve(item.path) === path.resolve(projectPath))
          : undefined;
        return {
          id: entry.id!,
          title: entry.thread_name?.trim() || "未命名任务",
          updatedAt: entry.updated_at ?? "",
          projectId: assignment?.projectId ?? inferredProject?.id ?? null,
          projectPath
        } satisfies CodexThread;
      });

    const selected = state["selected-project"];
    return {
      projects,
      threads,
      selectedProjectId: selected?.type === "local" && selected.projectId ? selected.projectId : null
    };
  } catch {
    return { projects: [], threads: [], selectedProjectId: null };
  }
}

export function assignThreadToProject(threadId: string, projectPath: string) {
  const operation = globalStateWriteChain.then(async () => {
    if (!projectPath) return null;

    const stateRaw = await fs.readFile(globalStateFile, "utf8");
    const state = JSON.parse(stateRaw) as RawGlobalState;
    const normalizedPath = path.resolve(projectPath);
    const projectEntry = Object.entries(state["local-projects"] ?? {}).find(([, project]) =>
      project.rootPaths?.some((rootPath) => path.resolve(rootPath) === normalizedPath)
    );
    if (!projectEntry) return null;

    const [projectKey, project] = projectEntry;
    const projectId = project.id ?? projectKey;
    state["thread-project-assignments"] = {
      ...(state["thread-project-assignments"] ?? {}),
      [threadId]: {
        projectKind: "local",
        projectId,
        cwd: normalizedPath,
        pendingCoreUpdate: false
      }
    };
    state["thread-workspace-root-hints"] = {
      ...(state["thread-workspace-root-hints"] ?? {}),
      [threadId]: normalizedPath
    };

    const temporaryFile = `${globalStateFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temporaryFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await fs.rename(temporaryFile, globalStateFile);
    return { projectId, projectPath: normalizedPath };
  });

  globalStateWriteChain = operation.then(
    () => undefined,
    () => undefined
  );
  return operation;
}

export async function getCodexMeta(): Promise<CodexMeta> {
  const [version, loginStatus, models, workspace] = await Promise.all([
    safeExec(["--version"]),
    safeExec(["login", "status"]),
    readModelsCache(),
    readCodexWorkspace()
  ]);

  return {
    version,
    loginStatus,
    executable: codexExecutable,
    defaultModel,
    defaultReasoningEffort,
    models,
    ...workspace
  };
}
