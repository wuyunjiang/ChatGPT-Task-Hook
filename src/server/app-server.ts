import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { codexExecutable } from "./config";

type JsonObject = Record<string, unknown>;

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type ProtocolMessage = {
  id?: number | string;
  method?: string;
  params?: JsonObject;
  result?: unknown;
  error?: { code?: number; message?: string };
};

export type AppServerNotification = {
  method: string;
  params: JsonObject;
};

const REQUEST_TIMEOUT_MS = 30_000;

export class CodexAppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderr = "";
  private pending = new Map<number, PendingRequest>();
  private notificationHandlers = new Set<(notification: AppServerNotification) => void>();
  private closeError: Error | null = null;

  get capturedStderr() {
    return this.stderr;
  }

  async start() {
    if (this.child) return;

    const child = spawn(
      codexExecutable,
      ["-c", "features.code_mode_host=true", "app-server", "--listen", "stdio://"],
      { env: process.env, stdio: ["pipe", "pipe", "pipe"] }
    );
    this.child = child;

    child.stdout.on("data", (chunk: Buffer) => this.readStdout(chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-120_000);
    });
    child.on("error", (error) => this.failAll(error));
    child.on("close", (code, signal) => {
      if (this.closeError) return;
      const detail = this.stderr.trim();
      const suffix = detail ? `\n${detail}` : "";
      this.failAll(new Error(`Codex app-server 已退出 (code=${code}, signal=${signal ?? "none"})${suffix}`));
    });

    await this.request("initialize", {
      clientInfo: {
        name: "chatgpt_task_hook_service",
        title: "ChatGPT Task Hook Service",
        version: "0.2.0"
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false
      }
    });
    this.notify("initialized", {});
  }

  onNotification(handler: (notification: AppServerNotification) => void) {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  request<T>(method: string, params: JsonObject): Promise<T> {
    const id = this.nextRequestId;
    this.nextRequestId += 1;

    return new Promise<T>((resolve, reject) => {
      if (!this.child || this.closeError) {
        reject(this.closeError ?? new Error("Codex app-server 尚未启动"));
        return;
      }

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server 请求超时: ${method}`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      });
      this.write({ id, method, params });
    });
  }

  close() {
    if (!this.child) return;
    this.closeError = new Error("Codex app-server 客户端已关闭");
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    this.child = null;
    this.rejectPending(this.closeError);
  }

  private notify(method: string, params: JsonObject) {
    this.write({ method, params });
  }

  private write(message: ProtocolMessage) {
    if (!this.child || !this.child.stdin.writable) {
      throw this.closeError ?? new Error("Codex app-server 连接不可写");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private readStdout(chunk: string) {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string) {
    let message: ProtocolMessage;
    try {
      message = JSON.parse(line) as ProtocolMessage;
    } catch {
      this.stderr = `${this.stderr}\n无法解析 app-server 输出: ${line}`.slice(-120_000);
      return;
    }

    if (message.id !== undefined && !message.method) {
      const id = typeof message.id === "number" ? message.id : Number(message.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? `Codex app-server 错误 ${message.error.code ?? ""}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.method) {
      const notification = { method: message.method, params: message.params ?? {} };
      for (const handler of this.notificationHandlers) handler(notification);
    }
  }

  private handleServerRequest(message: ProtocolMessage) {
    if (!this.child || message.id === undefined || !message.method) return;
    if (message.method === "currentTime/read") {
      this.write({ id: message.id, result: { currentTimeAt: Math.floor(Date.now() / 1000) } });
      return;
    }

    this.write({
      id: message.id,
      error: {
        code: -32601,
        message: `任务钩子服务无法处理交互式请求: ${message.method}`
      }
    });
  }

  private failAll(error: Error) {
    if (this.closeError) return;
    this.closeError = error;
    this.rejectPending(error);
  }

  private rejectPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
