import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type DesktopTurnCompletion = {
  status: "completed" | "interrupted" | "failed";
  finalMessage: string;
  error: string;
  durationMs: number | null;
};

type SessionEvent = {
  type?: string;
  payload?: {
    type?: string;
    turn_id?: string;
    message?: string;
    last_agent_message?: string;
    reason?: string;
    duration_ms?: number;
  };
};

const TURN_TIMEOUT_MS = Number.parseInt(process.env.CODEX_TURN_TIMEOUT_MS ?? "86400000", 10);
const POLL_INTERVAL_MS = 500;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sessionsRoot() {
  const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  return path.join(codexHome, "sessions");
}

async function findSessionFile(threadId: string) {
  try {
    const entries = await fs.readdir(sessionsRoot(), { recursive: true });
    const relativePath = entries.find((entry) => path.basename(entry).includes(threadId));
    return relativePath ? path.join(sessionsRoot(), relativePath) : null;
  } catch {
    return null;
  }
}

function readCompletion(contents: string, turnId: string): DesktopTurnCompletion | null {
  let latestAgentMessage = "";
  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;
    let event: SessionEvent;
    try {
      event = JSON.parse(line) as SessionEvent;
    } catch {
      continue;
    }

    const payload = event.payload;
    if (!payload || payload.turn_id !== turnId) continue;
    if (payload.type === "agent_message" && payload.message) latestAgentMessage = payload.message;

    if (payload.type === "task_complete") {
      return {
        status: "completed",
        finalMessage: payload.last_agent_message ?? latestAgentMessage,
        error: "",
        durationMs: payload.duration_ms ?? null
      };
    }

    if (payload.type === "turn_aborted") {
      return {
        status: "interrupted",
        finalMessage: latestAgentMessage,
        error: payload.reason ? `Codex 任务已中断: ${payload.reason}` : "Codex 任务已中断",
        durationMs: payload.duration_ms ?? null
      };
    }
  }

  return null;
}

export async function waitForDesktopTurn(threadId: string, turnId: string) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let sessionFile: string | null = null;

  while (Date.now() < deadline) {
    sessionFile ??= await findSessionFile(threadId);
    if (sessionFile) {
      try {
        const completion = readCompletion(await fs.readFile(sessionFile, "utf8"), turnId);
        if (completion) return completion;
      } catch {
        sessionFile = null;
      }
    }
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`Codex 任务执行超时 (${Math.round(TURN_TIMEOUT_MS / 60_000)} 分钟)`);
}
