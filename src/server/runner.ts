import fs from "node:fs/promises";
import path from "node:path";
import { CodexAppServerClient } from "./app-server";
import { appRoot, codexExecutable } from "./config";
import { assignThreadToProject } from "./codex";
import { sendTurnThroughCodexDesktop } from "./desktop-ipc";
import { HttpError } from "./errors";
import { waitForDesktopTurn } from "./session-monitor";
import { createRun, updateRun, updateTaskAfterRun } from "./store";
import type { Run, Task } from "../shared/types";

type ThreadResponse = {
  thread: { id: string };
};

type TurnResponse = {
  result: {
    turn: { id: string };
  };
};

function jsonPayload(payload: unknown) {
  if (payload === undefined || payload === null) return "";
  if (typeof payload === "object" && Object.keys(payload as Record<string, unknown>).length === 0) return "";
  return JSON.stringify(payload, null, 2);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function resolveTemplateValue(payload: unknown, parameter: string) {
  if (!isObject(payload)) return { found: false as const };

  if (Object.prototype.hasOwnProperty.call(payload, parameter)) {
    return { found: true as const, value: payload[parameter], topLevelKey: parameter };
  }

  const pathParts = parameter.split(".").map((part) => part.trim());
  if (pathParts.some((part) => !part)) return { found: false as const };

  let current: unknown = payload;
  for (const part of pathParts) {
    if (!isObject(current) || !Object.prototype.hasOwnProperty.call(current, part)) {
      return { found: false as const };
    }
    current = current[part];
  }
  return { found: true as const, value: current, topLevelKey: pathParts[0] };
}

function templateValue(value: unknown) {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}

function buildPrompt(task: Task, payload: unknown) {
  const usedTopLevelKeys = new Set<string>();
  const missingParameters = new Set<string>();
  const renderedPrompt = task.prompt.replace(/{{\s*([^{}]+?)\s*}}/g, (_placeholder, rawParameter: string) => {
    const parameter = rawParameter.trim();
    const resolved = resolveTemplateValue(payload, parameter);
    if (!resolved.found) {
      missingParameters.add(parameter);
      return `{{${parameter}}}`;
    }
    usedTopLevelKeys.add(resolved.topLevelKey);
    return templateValue(resolved.value);
  });

  if (missingParameters.size > 0) {
    throw new HttpError(`缺少接口参数: ${Array.from(missingParameters).join(", ")}`, 400);
  }

  const remainingPayload = isObject(payload) && !Array.isArray(payload)
    ? Object.fromEntries(Object.entries(payload).filter(([key]) => !usedTopLevelKeys.has(key)))
    : payload;
  const payloadText = jsonPayload(remainingPayload);
  if (!payloadText) return renderedPrompt;
  return `${renderedPrompt.trim()}\n\n---\n接口触发载荷(JSON):\n${payloadText}\n`;
}

async function resolveWorkingDirectory(task: Task) {
  const cwd = task.projectPath ? path.resolve(task.projectPath) : appRoot;
  let stat;
  try {
    stat = await fs.stat(cwd);
  } catch {
    throw new HttpError(`项目路径不存在: ${cwd}`, 400);
  }
  if (!stat.isDirectory()) {
    throw new HttpError(`项目路径不是目录: ${cwd}`, 400);
  }
  return cwd;
}

function commandPreview(task: Task, cwd: string) {
  const operation = task.runTarget === "existing" ? `续接任务 ${task.targetThreadId}` : `创建任务 ${task.title}`;
  return [
    `${codexExecutable} app-server --listen stdio://`,
    operation,
    "通过 Codex Desktop 发送用户输入",
    `项目: ${cwd}`,
    `模型: ${task.model}`,
    `推理: ${task.reasoningEffort}`
  ].join("\n");
}

export async function triggerCodexRun(task: Task, payload: unknown, source: Run["source"], force = false) {
  if (task.status === "paused" && !force) {
    throw new HttpError("任务已暂停，接口触发被拒绝", 409);
  }
  if (!task.prompt.trim()) {
    throw new HttpError("任务描述为空", 400);
  }
  if (task.runTarget === "existing" && !task.targetThreadId.trim()) {
    throw new HttpError("运行于已有任务时，需要选择任务", 400);
  }

  const cwd = await resolveWorkingDirectory(task);
  const prompt = buildPrompt(task, payload);
  const run = await createRun({
    taskId: task.id,
    status: "queued",
    source,
    payload,
    commandPreview: commandPreview(task, cwd),
    threadId: null,
    turnId: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    exitCode: null,
    signal: null,
    output: "",
    error: "",
    finalMessage: ""
  });

  void runInCodex(run, task, cwd, prompt);
  return run;
}

async function runInCodex(run: Run, task: Task, cwd: string, prompt: string) {
  const startedAt = Date.now();
  let client = new CodexAppServerClient();
  let threadId: string | null = null;
  let turnId: string | null = null;
  const protocolDetails: string[] = [];

  await updateRun(run.id, {
    status: "running",
    startedAt: new Date(startedAt).toISOString(),
    output: "正在连接 Codex 桌面任务服务..."
  });

  try {
    await client.start();

    if (task.runTarget === "existing") {
      const response = await client.request<ThreadResponse>("thread/resume", {
        threadId: task.targetThreadId,
        model: task.model,
        cwd,
        config: { model_reasoning_effort: task.reasoningEffort }
      });
      threadId = response.thread.id;
    } else {
      const response = await client.request<ThreadResponse>("thread/start", {
        model: task.model,
        cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        config: { model_reasoning_effort: task.reasoningEffort },
        ephemeral: false,
        historyMode: "legacy",
        sessionStartSource: "startup",
        threadSource: "automation"
      });
      threadId = response.thread.id;
      await assignThreadToProject(threadId, task.projectPath);
      await client.request("thread/name/set", { threadId, name: task.title });
    }

    await updateRun(run.id, {
      threadId,
      output: task.runTarget === "existing"
        ? `已续接 Codex 任务 ${threadId}，正在由桌面端发送任务内容...`
        : `已在 Codex 创建任务 ${threadId}，正在打开并连接桌面端...`
    });

    protocolDetails.push(client.capturedStderr.trim());
    client.close();

    const turnResponse = await sendTurnThroughCodexDesktop(threadId, {
      input: [{ type: "text", text: prompt, text_elements: [] }],
      cwd,
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
      collaborationMode: {
        mode: "default",
        settings: {
          model: task.model,
          reasoning_effort: task.reasoningEffort,
          developer_instructions: null
        }
      }
    });
    turnId = turnResponse.result.turn.id;
    await updateRun(run.id, {
      turnId,
      output: `任务内容已由 Codex Desktop 发送\nthread: ${threadId}\nturn: ${turnId}`
    });

    const completed = await waitForDesktopTurn(threadId, turnId);
    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;
    const succeeded = completed.status === "completed";
    const status = succeeded ? "succeeded" : "failed";
    const turnError = completed.error || (succeeded ? "" : `Codex 任务状态: ${completed.status}`);

    await updateRun(run.id, {
      status,
      finishedAt: new Date(finishedAt).toISOString(),
      durationMs,
      exitCode: succeeded ? 0 : 1,
      output: `任务内容已由 Codex Desktop 发送\nthread: ${threadId}\nturn: ${turnId}`,
      error: turnError,
      finalMessage: completed.finalMessage
    });
    await updateTaskAfterRun(task.id, status, durationMs);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;
    protocolDetails.push(client.capturedStderr.trim());
    const details = protocolDetails.filter(Boolean).join("\n");
    const message = details ? `${failure.message}\n${details}` : failure.message;

    await updateRun(run.id, {
      status: "failed",
      threadId,
      turnId,
      finishedAt: new Date(finishedAt).toISOString(),
      durationMs,
      exitCode: 1,
      error: message,
      finalMessage: ""
    });
    await updateTaskAfterRun(task.id, "failed", durationMs);
  } finally {
    client.close();
  }
}
