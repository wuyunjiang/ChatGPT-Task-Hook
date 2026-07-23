import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-hook-smoke-"));
const fakeCodex = path.join(tempDir, "fake-codex.mjs");
const fakeProtocolLog = path.join(tempDir, "fake-protocol.jsonl");
const fakeIpcLog = path.join(tempDir, "fake-ipc.jsonl");
const fakeIpcSocket = path.join(tempDir, "ipc.sock");
const fakeDesktopState = path.join(tempDir, "desktop-state.json");
const fakeCodexHome = path.join(tempDir, "codex-home");
const fakeSessionsDir = path.join(fakeCodexHome, "sessions", "2026", "07", "20");
const indexedThreadId = "019f7fff-2c0e-7490-a5ad-69f0b0316ac8";
const testPort = 53000 + (process.pid % 1000);
const baseUrl = `http://127.0.0.1:${testPort}`;

await fs.writeFile(
  fakeCodex,
  `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli smoke-test");
  process.exit(0);
}
if (args[0] === "login") {
  console.log("Logged in using ChatGPT (smoke-test)");
  process.exit(0);
}
if (!args.includes("app-server")) process.exit(2);

const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const log = (message) => {
  if (process.env.FAKE_CODEX_LOG) {
    fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(message) + "\\n");
  }
};

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const message = JSON.parse(line);
  log(message);
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "fake", platformFamily: "unix", platformOs: "macos" } });
    return;
  }
  if (message.method === "initialized") return;
  if (message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread-smoke-new" } } });
    return;
  }
  if (message.method === "thread/resume") {
    send({ id: message.id, result: { thread: { id: message.params.threadId } } });
    return;
  }
  if (message.method === "thread/name/set") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "thread/read") {
    const state = JSON.parse(fs.readFileSync(process.env.FAKE_DESKTOP_STATE, "utf8"));
    send({
      id: message.id,
      result: {
        thread: {
          id: message.params.threadId,
          turns: state[message.params.threadId]?.turns ?? []
        }
      }
    });
    return;
  }
  if (message.method === "turn/start") {
    const turnId = "turn-smoke-" + Date.now();
    const threadId = message.params.threadId;
    const item = {
      type: "agentMessage",
      id: "message-smoke",
      text: "fake Codex desktop task result",
      phase: "final_answer",
      memoryCitation: null
    };
    send({ id: message.id, result: { turn: { id: turnId } } });
    setTimeout(() => {
      send({ method: "item/completed", params: { threadId, turnId, item, completedAtMs: Date.now() } });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            status: "completed",
            items: [item],
            error: null,
            itemsView: "full",
            startedAt: Math.floor(Date.now() / 1000),
            completedAt: Math.floor(Date.now() / 1000),
            durationMs: 5
          }
        }
      });
    }, 5);
  }
});
`,
  { mode: 0o755 }
);

await fs.mkdir(fakeCodexHome, { recursive: true });
await fs.mkdir(fakeSessionsDir, { recursive: true });
await fs.writeFile(
  path.join(fakeCodexHome, ".codex-global-state.json"),
  JSON.stringify({
    "local-projects": {
      "project-smoke": {
        id: "project-smoke",
        name: "Smoke project",
        rootPaths: [tempDir]
      }
    },
    "project-order": ["project-smoke"],
    "thread-project-assignments": {},
    "thread-workspace-root-hints": {}
  })
);
await fs.writeFile(
  path.join(fakeCodexHome, "session_index.jsonl"),
  `${JSON.stringify({ id: indexedThreadId, thread_name: "Indexed task", updated_at: "2026-07-20T14:47:38.974Z" })}\n`
);
await fs.writeFile(
  path.join(fakeSessionsDir, `rollout-smoke-${indexedThreadId}.jsonl`),
  `${JSON.stringify({ type: "session_meta", payload: { id: indexedThreadId, cwd: tempDir } })}\n`
);
await fs.writeFile(fakeDesktopState, "{}");

function encodeIpcFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

let fakeTurnCounter = 0;
const fakeIpcServer = net.createServer((socket) => {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (buffer.length < length + 4) return;
      const message = JSON.parse(buffer.subarray(4, length + 4).toString("utf8"));
      buffer = buffer.subarray(length + 4);
      fsSync.appendFileSync(fakeIpcLog, `${JSON.stringify(message)}\n`);

      if (message.method === "initialize") {
        socket.write(encodeIpcFrame({
          type: "response",
          requestId: message.requestId,
          resultType: "success",
          method: "initialize",
          handledByClientId: "fake-service-client",
          result: { clientId: "fake-service-client" }
        }));
        continue;
      }

      if (message.method === "thread-follower-start-turn") {
        fakeTurnCounter += 1;
        const turnId = `turn-smoke-${fakeTurnCounter}`;
        const threadId = message.params.conversationId;
        const item = {
          type: "agentMessage",
          id: `message-smoke-${fakeTurnCounter}`,
          text: "fake Codex desktop task result",
          phase: "final_answer",
          memoryCitation: null
        };
        const state = JSON.parse(fsSync.readFileSync(fakeDesktopState, "utf8"));
        const turns = state[threadId]?.turns ?? [];
        state[threadId] = {
          turns: [...turns, {
            id: turnId,
            status: "completed",
            items: [item],
            error: null,
            itemsView: "full",
            startedAt: Math.floor(Date.now() / 1000),
            completedAt: Math.floor(Date.now() / 1000),
            durationMs: 5
          }]
        };
        fsSync.writeFileSync(fakeDesktopState, JSON.stringify(state));
        const sessionFile = path.join(fakeSessionsDir, `rollout-smoke-${threadId}.jsonl`);
        fsSync.appendFileSync(sessionFile, `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "event_msg",
          payload: { type: "task_started", turn_id: turnId }
        })}\n${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: turnId,
            last_agent_message: item.text,
            duration_ms: 5
          }
        })}\n`);
        socket.write(encodeIpcFrame({
          type: "response",
          requestId: message.requestId,
          resultType: "success",
          method: message.method,
          handledByClientId: "fake-desktop-owner",
          result: { result: { turn: { id: turnId, status: "inProgress", items: [] } } }
        }));
      }
    }
  });
});
await new Promise((resolve, reject) => {
  fakeIpcServer.once("error", reject);
  fakeIpcServer.listen(fakeIpcSocket, resolve);
});

const server = spawn(path.join(root, "node_modules", ".bin", "tsx"), ["src/server/index.ts"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(testPort),
    HOST: "127.0.0.1",
    CODEX_BIN: fakeCodex,
    CODEX_HOME: fakeCodexHome,
    FAKE_CODEX_LOG: fakeProtocolLog,
    FAKE_DESKTOP_STATE: fakeDesktopState,
    CODEX_DESKTOP_IPC_SOCKET: fakeIpcSocket,
    CODEX_DESKTOP_READY_DELAY_MS: "0",
    CODEX_SKIP_OPEN_THREAD: "1",
    TASK_HOOK_DATA_DIR: path.join(tempDir, "data")
  },
  stdio: ["ignore", "pipe", "pipe"]
});

let serverOutput = "";
server.stdout.on("data", (chunk) => {
  serverOutput += chunk.toString();
});
server.stderr.on("data", (chunk) => {
  serverOutput += chunk.toString();
});

async function request(url, options) {
  const response = await fetch(`${baseUrl}${url}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options?.headers ?? {})
    }
  });
  let body = null;
  if (response.status !== 204) body = await response.json();
  return { response, body };
}

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const { response } = await request("/api/health");
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`测试服务启动失败\n${serverOutput}`);
}

async function waitForCompletedRun(taskId, minimumRuns) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const { body } = await request(`/api/tasks/${taskId}/runs`);
    if (body.runs.length >= minimumRuns && body.runs.every((run) => run.status === "succeeded")) {
      return body.runs;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("假执行任务未按时完成");
}

try {
  await waitForServer();

  const meta = await request("/api/codex");
  assert.equal(meta.response.status, 200);
  assert.ok(Array.isArray(meta.body.models));
  assert.ok(Array.isArray(meta.body.projects));
  assert.ok(Array.isArray(meta.body.threads));
  const indexedThread = meta.body.threads.find((thread) => thread.id === indexedThreadId);
  assert.equal(indexedThread.projectId, "project-smoke");
  assert.equal(indexedThread.projectPath, tempDir);

  const created = await request("/api/tasks", {
    method: "POST",
    body: JSON.stringify({
      title: "Smoke test",
      prompt: "Return a fake result",
      projectPath: tempDir,
      model: "gpt-5.5",
      reasoningEffort: "medium"
    })
  });
  assert.equal(created.response.status, 201);
  const taskId = created.body.task.id;

  const paused = await request(`/api/tasks/${taskId}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "paused" })
  });
  assert.equal(paused.body.task.status, "paused");

  const pausedList = await request("/api/tasks?filter=paused");
  assert.equal(pausedList.body.tasks.length, 1);
  assert.equal(pausedList.body.tasks[0].id, taskId);

  const rejectedTrigger = await request(`/api/tasks/${taskId}/trigger`, {
    method: "POST",
    body: JSON.stringify({ event: "blocked" })
  });
  assert.equal(rejectedTrigger.response.status, 409);

  const manualRun = await request(`/api/tasks/${taskId}/run`, {
    method: "POST",
    body: JSON.stringify({ payload: { source: "smoke" } })
  });
  assert.equal(manualRun.response.status, 202);
  await waitForCompletedRun(taskId, 1);

  const enabled = await request(`/api/tasks/${taskId}`, {
    method: "PATCH",
    body: JSON.stringify({
      status: "enabled",
      triggerSecret: "smoke-secret",
      prompt: "内容：{{content}}\n设置：{{settings}}\n频道：{{meta.channel}}"
    })
  });
  assert.equal(enabled.body.task.status, "enabled");

  const unauthorized = await request(`/api/tasks/${taskId}/trigger`, {
    method: "POST",
    body: JSON.stringify({ event: "unauthorized" })
  });
  assert.equal(unauthorized.response.status, 401);

  const missingParameter = await request(`/api/tasks/${taskId}/trigger`, {
    method: "POST",
    headers: { Authorization: "Bearer smoke-secret" },
    body: JSON.stringify({ content: "这是内容" })
  });
  assert.equal(missingParameter.response.status, 400);
  assert.match(missingParameter.body.error, /缺少接口参数/);
  const runsAfterMissingParameter = await request(`/api/tasks/${taskId}/runs`);
  assert.equal(runsAfterMissingParameter.body.runs.length, 1);

  const authorized = await request(`/api/tasks/${taskId}/trigger`, {
    method: "POST",
    headers: { Authorization: "Bearer smoke-secret" },
    body: JSON.stringify({
      content: "这是内容",
      settings: { format: "short" },
      meta: { channel: "X" }
    })
  });
  assert.equal(authorized.response.status, 202);
  const runs = await waitForCompletedRun(taskId, 2);
  assert.equal(runs[0].finalMessage.trim(), "fake Codex desktop task result");
  assert.equal(runs[0].threadId, "thread-smoke-new");
  assert.ok(runs[0].turnId.startsWith("turn-smoke-"));

  const openedThread = await request(`/api/codex/threads/${indexedThreadId}/open`, { method: "POST" });
  assert.equal(openedThread.response.status, 200);
  assert.equal(openedThread.body.ok, true);

  const existing = await request(`/api/tasks/${taskId}`, {
    method: "PATCH",
    body: JSON.stringify({
      runTarget: "existing",
      targetThreadId: "thread-smoke-existing",
      prompt: "Return a fake result"
    })
  });
  assert.equal(existing.body.task.runTarget, "existing");
  const resumedRun = await request(`/api/tasks/${taskId}/run`, {
    method: "POST",
    body: JSON.stringify({ payload: {} })
  });
  assert.equal(resumedRun.response.status, 202);
  const resumedRuns = await waitForCompletedRun(taskId, 3);
  assert.equal(resumedRuns[0].threadId, "thread-smoke-existing");

  const protocolMessages = (await fs.readFile(fakeProtocolLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(protocolMessages.some((message) => message.method === "thread/start"));
  assert.ok(protocolMessages.some((message) => message.method === "thread/name/set"));
  assert.ok(protocolMessages.some((message) => message.method === "thread/resume"));
  assert.equal(protocolMessages.filter((message) => message.method === "turn/start").length, 0);
  assert.equal(protocolMessages.filter((message) => message.method === "thread/read").length, 0);

  const ipcMessages = (await fs.readFile(fakeIpcLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const forwardedTurns = ipcMessages.filter((message) => message.method === "thread-follower-start-turn");
  assert.equal(forwardedTurns.length, 3);
  assert.equal(forwardedTurns[0].version, 1);
  assert.equal(forwardedTurns[0].params.turnStartParams.input[0].type, "text");
  assert.equal(
    forwardedTurns[1].params.turnStartParams.input[0].text,
    '内容：这是内容\n设置：{\n  "format": "short"\n}\n频道：X'
  );

  const assignedState = JSON.parse(await fs.readFile(path.join(fakeCodexHome, ".codex-global-state.json"), "utf8"));
  assert.equal(assignedState["thread-project-assignments"]["thread-smoke-new"].projectId, "project-smoke");

  const deleted = await request(`/api/tasks/${taskId}`, { method: "DELETE" });
  assert.equal(deleted.response.status, 204);
  const empty = await request("/api/tasks");
  assert.equal(empty.body.tasks.length, 0);
  const deletedRuns = await request(`/api/tasks/${taskId}/runs`);
  assert.equal(deletedRuns.body.runs.length, 0);

  console.log("Smoke test passed: CRUD, parameter templates, status/auth, desktop turns, project assignment, history, and deletion.");
} finally {
  server.kill("SIGTERM");
  await new Promise((resolve) => server.once("close", resolve));
  await new Promise((resolve) => fakeIpcServer.close(resolve));
  await fs.rm(tempDir, { recursive: true, force: true });
}
