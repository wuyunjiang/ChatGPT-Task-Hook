import { execFile } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

type IpcResponse = {
  type: "response";
  requestId: string;
  resultType: "success" | "error";
  method?: string;
  error?: string;
  result?: unknown;
};

type PendingRequest = {
  resolve: (response: IpcResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type DesktopTurnStartParams = {
  input: Array<{ type: "text"; text: string; text_elements: never[] }>;
  cwd: string;
  approvalPolicy: "never";
  sandboxPolicy: { type: "dangerFullAccess" };
  collaborationMode: {
    mode: "default";
    settings: {
      model: string;
      reasoning_effort: string;
      developer_instructions: null;
    };
  };
};

type DesktopTurnStartResponse = {
  result: {
    turn: { id: string };
  };
};

const execFileAsync = promisify(execFile);
const CONNECT_TIMEOUT_MS = Number.parseInt(process.env.CODEX_DESKTOP_CONNECT_TIMEOUT_MS ?? "20000", 10);
const READY_DELAY_MS = Number.parseInt(process.env.CODEX_DESKTOP_READY_DELAY_MS ?? "1800", 10);
const REQUEST_TIMEOUT_MS = Number.parseInt(process.env.CODEX_DESKTOP_REQUEST_TIMEOUT_MS ?? "60000", 10);
const RETRY_DELAY_MS = 400;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function desktopSocketPath() {
  return process.env.CODEX_DESKTOP_IPC_SOCKET
    ? path.resolve(process.env.CODEX_DESKTOP_IPC_SOCKET)
    : path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "ipc", "ipc.sock");
}

function encodeFrame(message: unknown) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export async function openCodexThread(threadId: string) {
  if (process.env.CODEX_SKIP_OPEN_THREAD === "1") return;

  const url = `codex://threads/${encodeURIComponent(threadId)}`;
  if (process.platform === "darwin") {
    await execFileAsync("open", [url]);
  } else if (process.platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", url]);
  } else {
    await execFileAsync("xdg-open", [url]);
  }
}

export class CodexDesktopIpcClient {
  private socket: net.Socket | null = null;
  private buffer = Buffer.alloc(0);
  private clientId = "initializing-client";
  private pending = new Map<string, PendingRequest>();

  async connect() {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    let lastError: Error | null = null;

    while (Date.now() < deadline) {
      try {
        await this.connectOnce();
        const response = await this.requestRaw("initialize", { clientType: "chatgpt-task-hook-service" }, 0, 5_000);
        const result = response as { clientId?: string };
        if (!result.clientId) throw new Error("Codex Desktop IPC 初始化响应缺少 clientId");
        this.clientId = result.clientId;
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        this.destroySocket();
        await sleep(RETRY_DELAY_MS);
      }
    }

    throw new Error(`无法连接 Codex Desktop：${lastError?.message ?? "IPC 超时"}`);
  }

  async startTurn(threadId: string, turnStartParams: DesktopTurnStartParams) {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    let lastError: Error | null = null;

    while (Date.now() < deadline) {
      try {
        return await this.requestRaw<DesktopTurnStartResponse>(
          "thread-follower-start-turn",
          { conversationId: threadId, turnStartParams },
          1,
          REQUEST_TIMEOUT_MS
        );
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (!lastError.message.includes("no-client-found")) throw lastError;
        await sleep(RETRY_DELAY_MS);
      }
    }

    throw new Error(`Codex Desktop 未能加载目标任务：${lastError?.message ?? "等待超时"}`);
  }

  close() {
    this.destroySocket();
  }

  private async connectOnce() {
    const socket = net.createConnection(desktopSocketPath());
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        socket.off("connect", onConnect);
        socket.off("error", onError);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });

    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => this.handleData(chunk));
    socket.on("error", (error) => this.failPending(error));
    socket.on("close", () => this.failPending(new Error("Codex Desktop IPC 连接已关闭")));
  }

  private requestRaw<T = unknown>(method: string, params: unknown, version: number, timeoutMs: number) {
    const socket = this.socket;
    if (!socket?.writable) return Promise.reject(new Error("Codex Desktop IPC 未连接"));

    const requestId = crypto.randomUUID();
    const message = {
      type: "request",
      requestId,
      sourceClientId: this.clientId,
      version,
      method,
      params,
      timeoutMs
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Codex Desktop IPC 请求超时: ${method}`));
      }, timeoutMs + 1_000);

      this.pending.set(requestId, {
        resolve: (response) => {
          if (response.resultType === "error") {
            reject(new Error(response.error ?? `Codex Desktop IPC 请求失败: ${method}`));
            return;
          }
          resolve(response.result as T);
        },
        reject,
        timer
      });
      socket.write(encodeFrame(message));
    });
  }

  private handleData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (this.buffer.length < length + 4) return;

      const message = JSON.parse(this.buffer.subarray(4, length + 4).toString("utf8")) as {
        type: string;
        requestId?: string;
        resultType?: "success" | "error";
        method?: string;
        error?: string;
        result?: unknown;
      };
      this.buffer = this.buffer.subarray(length + 4);

      if (message.type === "client-discovery-request" && message.requestId) {
        this.socket?.write(encodeFrame({
          type: "client-discovery-response",
          requestId: message.requestId,
          response: { canHandle: false }
        }));
        continue;
      }

      if (message.type !== "response" || !message.requestId) continue;
      const pending = this.pending.get(message.requestId);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(message.requestId);
      pending.resolve(message as IpcResponse);
    }
  }

  private failPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private destroySocket() {
    this.socket?.destroy();
    this.socket = null;
    this.clientId = "initializing-client";
    this.buffer = Buffer.alloc(0);
  }
}

export async function sendTurnThroughCodexDesktop(
  threadId: string,
  turnStartParams: DesktopTurnStartParams
) {
  await openCodexThread(threadId);
  await sleep(READY_DELAY_MS);

  const client = new CodexDesktopIpcClient();
  try {
    await client.connect();
    return await client.startTurn(threadId, turnStartParams);
  } finally {
    client.close();
  }
}
