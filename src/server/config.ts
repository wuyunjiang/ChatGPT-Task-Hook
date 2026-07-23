import path from "node:path";

export const appRoot = process.cwd();
export const dataDir = path.resolve(appRoot, process.env.TASK_HOOK_DATA_DIR ?? "data");
export const runOutputDir = path.join(dataDir, "run-output");
export const port = Number.parseInt(process.env.PORT ?? "5173", 10);
export const bindHost = process.env.HOST ?? "127.0.0.1";
export const codexExecutable = process.env.CODEX_BIN ?? "codex";
export const defaultModel = process.env.CODEX_DEFAULT_MODEL ?? "gpt-5.5";
export const defaultReasoningEffort = process.env.CODEX_DEFAULT_REASONING ?? "xhigh";
