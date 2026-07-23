import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindHost, port } from "./config";
import { getCodexMeta } from "./codex";
import {
  createEmptyDraft,
  createTask,
  deleteTask,
  getTask,
  listRuns,
  listTasks,
  updateTask
} from "./store";
import { triggerCodexRun } from "./runner";
import { openCodexThread } from "./desktop-ipc";
import { HttpError } from "./errors";
import type { ApiError } from "../shared/types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === "production";

const app = express();
app.use(express.json({ limit: "2mb" }));

function sendError(res: express.Response, status: number, message: string) {
  const body: ApiError = { error: message };
  res.status(status).json(body);
}

function checkTriggerSecret(req: express.Request, taskSecret: string) {
  if (!taskSecret) return true;
  const bearer = req.header("authorization")?.replace(/^Bearer\s+/i, "");
  const queryToken = typeof req.query.token === "string" ? req.query.token : "";
  const bodyToken = typeof req.body?.token === "string" ? req.body.token : "";
  return bearer === taskSecret || queryToken === taskSecret || bodyToken === taskSecret;
}

function triggerPayload(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body ?? {};
  const { token: _token, ...payload } = body as Record<string, unknown>;
  return payload;
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/codex", async (_req, res, next) => {
  try {
    res.json(await getCodexMeta());
  } catch (error) {
    next(error);
  }
});

app.post("/api/codex/threads/:id/open", async (req, res, next) => {
  try {
    const threadId = req.params.id.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
      return sendError(res, 400, "Codex 会话 ID 无效");
    }
    await openCodexThread(threadId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/tasks", async (req, res, next) => {
  try {
    const filter = typeof req.query.filter === "string" ? req.query.filter : "all";
    const query = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const tasks = (await listTasks()).filter((task) => {
      const matchesFilter =
        filter === "enabled" ? task.status === "enabled" : filter === "paused" ? task.status === "paused" : true;
      const haystack = `${task.title} ${task.prompt} ${task.projectPath} ${task.targetThreadId}`.toLowerCase();
      return matchesFilter && (!query || haystack.includes(query));
    });
    res.json({ tasks, draft: createEmptyDraft() });
  } catch (error) {
    next(error);
  }
});

app.post("/api/tasks", async (req, res, next) => {
  try {
    const task = await createTask(req.body ?? {});
    res.status(201).json({ task });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/tasks/:id", async (req, res, next) => {
  try {
    const task = await updateTask(req.params.id, req.body ?? {});
    if (!task) return sendError(res, 404, "任务不存在");
    res.json({ task });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/tasks/:id", async (req, res, next) => {
  try {
    const deleted = await deleteTask(req.params.id);
    if (!deleted) return sendError(res, 404, "任务不存在");
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.get("/api/tasks/:id/runs", async (req, res, next) => {
  try {
    res.json({ runs: await listRuns(req.params.id) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/tasks/:id/run", async (req, res, next) => {
  try {
    const task = await getTask(req.params.id);
    if (!task) return sendError(res, 404, "任务不存在");
    const run = await triggerCodexRun(task, req.body?.payload ?? {}, "manual", true);
    res.status(202).json({ run });
  } catch (error) {
    next(error);
  }
});

app.post("/api/tasks/:id/trigger", async (req, res, next) => {
  try {
    const task = await getTask(req.params.id);
    if (!task) return sendError(res, 404, "任务不存在");
    if (!checkTriggerSecret(req, task.triggerSecret)) return sendError(res, 401, "触发密钥不正确");
    const run = await triggerCodexRun(task, triggerPayload(req.body), "api", false);
    res.status(202).json({ run });
  } catch (error) {
    next(error);
  }
});

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const message = error instanceof Error ? error.message : "服务异常";
  const expressStatus = typeof (error as { status?: unknown })?.status === "number"
    ? (error as { status: number }).status
    : 500;
  const status = error instanceof HttpError ? error.status : expressStatus;
  sendError(res, status >= 400 && status <= 599 ? status : 500, message);
});

if (isProduction) {
  const clientDir = path.resolve(__dirname, "../../dist/client");
  app.use(express.static(clientDir));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(clientDir, "index.html"));
  });
} else {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "spa"
  });
  app.use(vite.middlewares);
}

function startServer(candidatePort: number, attempts = 0) {
  const server = app.listen(candidatePort, bindHost);

  server.once("listening", () => {
    console.log(`Task hook service running at http://${bindHost}:${candidatePort}`);
  });

  server.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE" && attempts < 20) {
      startServer(candidatePort + 1, attempts + 1);
      return;
    }
    throw error;
  });
}

startServer(port);
