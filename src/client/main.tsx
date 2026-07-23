import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  Clipboard,
  Folder,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCcw,
  Search,
  Trash2,
  X
} from "lucide-react";
import type {
  ApiError,
  CodexMeta,
  ReasoningEffort,
  Run,
  RunStatus,
  RunTarget,
  Task,
  TaskDraft,
  TaskStatus
} from "../shared/types";
import "./styles.css";

type Filter = "all" | "enabled" | "paused";

type SelectOption = {
  value: string;
  label: string;
  description?: string;
};

const emptyDraft: TaskDraft = {
  title: "新接口触发任务",
  prompt: "",
  status: "enabled",
  runTarget: "new",
  projectPath: "",
  targetThreadId: "",
  model: "gpt-5.5",
  reasoningEffort: "xhigh",
  triggerSecret: ""
};

const allEffortOptions: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "none", label: "无" },
  { value: "minimal", label: "最小" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
  { value: "max", label: "最大" },
  { value: "ultra", label: "Ultra" }
];

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options?.headers ?? {})
    }
  });

  if (!response.ok) {
    let message = response.statusText;
    try {
      message = ((await response.json()) as ApiError).error || message;
    } catch {
      // Keep the status text when the response is not JSON.
    }
    throw new Error(message);
  }

  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function taskToDraft(task: Task): TaskDraft {
  return {
    title: task.title,
    prompt: task.prompt,
    status: task.status,
    runTarget: task.runTarget,
    projectPath: task.projectPath,
    targetThreadId: task.targetThreadId,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    triggerSecret: task.triggerSecret
  };
}

function draftsEqual(left: TaskDraft, right: TaskDraft) {
  return Object.keys(left).every((key) => left[key as keyof TaskDraft] === right[key as keyof TaskDraft]);
}

function statusText(status: RunStatus | null) {
  if (!status) return "等待接口触发";
  if (status === "running") return "运行中";
  if (status === "queued") return "排队中";
  if (status === "succeeded") return "上次成功";
  return "上次失败";
}

function formatDate(value: string | null) {
  if (!value) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function formatDuration(ms: number | null) {
  if (!ms) return "";
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function runStatusClass(status: RunStatus | null) {
  if (status === "succeeded") return "ok";
  if (status === "failed") return "bad";
  if (status === "running" || status === "queued") return "active";
  return "";
}

function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<TaskDraft>(emptyDraft);
  const [dirty, setDirty] = useState(false);
  const [runs, setRuns] = useState<Run[]>([]);
  const [meta, setMeta] = useState<CodexMeta | null>(null);
  const [toast, setToast] = useState("");
  const [menuTaskId, setMenuTaskId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [openingRunId, setOpeningRunId] = useState<string | null>(null);

  const selectedTask = tasks.find((task) => task.id === selectedId) ?? null;
  const visibleTasks = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return tasks.filter((task) => {
      const matchesFilter = filter === "all" || task.status === filter;
      const haystack = `${task.title} ${task.prompt} ${task.projectPath} ${task.targetThreadId}`.toLowerCase();
      return matchesFilter && (!normalizedQuery || haystack.includes(normalizedQuery));
    });
  }, [filter, query, tasks]);

  const modelOptions = useMemo<SelectOption[]>(() => {
    const models = meta?.models ?? [];
    const options: SelectOption[] = models.map((model) => ({
      value: model.slug,
      label: model.displayName,
      description: model.description
    }));
    if (draft.model && !models.some((model) => model.slug === draft.model)) {
      options.unshift({ value: draft.model, label: draft.model });
    }
    return options;
  }, [draft.model, meta]);

  const effortOptions = useMemo<SelectOption[]>(() => {
    const supported = meta?.models.find((model) => model.slug === draft.model)?.supportedReasoningEfforts ?? [];
    const options = supported.length > 0
      ? allEffortOptions.filter((option) => supported.includes(option.value))
      : allEffortOptions;
    if (!options.some((option) => option.value === draft.reasoningEffort)) {
      return [{ value: draft.reasoningEffort, label: draft.reasoningEffort }, ...options];
    }
    return options;
  }, [draft.model, draft.reasoningEffort, meta]);

  const projectOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [{ value: "", label: "无", description: "使用本服务所在目录" }];
    for (const project of meta?.projects ?? []) {
      options.push({ value: project.path, label: project.name, description: project.path });
    }
    if (draft.projectPath && !options.some((option) => option.value === draft.projectPath)) {
      options.splice(1, 0, { value: draft.projectPath, label: draft.projectPath, description: "自定义项目路径" });
    }
    return options;
  }, [draft.projectPath, meta]);

  const threadOptions = useMemo<SelectOption[]>(() => {
    const options = (meta?.threads ?? [])
      .filter((thread) => !draft.projectPath || thread.projectPath === draft.projectPath)
      .slice(0, 100)
      .map((thread) => ({
        value: thread.id,
        label: thread.title,
        description: `${formatDate(thread.updatedAt)} · ${thread.id}`
      }));
    if (draft.targetThreadId && !options.some((option) => option.value === draft.targetThreadId)) {
      options.unshift({ value: draft.targetThreadId, label: draft.targetThreadId, description: "已保存的任务 ID" });
    }
    return options;
  }, [draft.projectPath, draft.targetThreadId, meta]);

  const triggerUrl = selectedId
    ? `${window.location.origin}/api/tasks/${selectedId}/trigger${draft.triggerSecret ? `?token=${encodeURIComponent(draft.triggerSecret)}` : ""}`
    : "";

  useEffect(() => {
    let active = true;
    Promise.all([
      api<{ tasks: Task[]; draft: TaskDraft }>("/api/tasks"),
      api<CodexMeta>("/api/codex")
    ])
      .then(([taskResult, codexMeta]) => {
        if (!active) return;
        setTasks(taskResult.tasks);
        setMeta(codexMeta);
        const firstTask = taskResult.tasks[0];
        if (firstTask) {
          setSelectedId(firstTask.id);
          setDraft(taskToDraft(firstTask));
        } else {
          setDraft(taskResult.draft);
        }
      })
      .catch((error) => showToast(error instanceof Error ? error.message : "读取数据失败"));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    loadRuns(selectedId).catch((error) => showToast(error instanceof Error ? error.message : "读取运行记录失败"));
  }, [selectedId]);

  useEffect(() => {
    const hasRunning = runs.some((run) => run.status === "running" || run.status === "queued");
    if (!selectedId || !hasRunning) return;
    const timer = window.setInterval(() => {
      loadRuns(selectedId).catch(() => undefined);
      refreshTasks().catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [runs, selectedId]);

  function showToast(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(""), 2800);
  }

  function updateDraft(patch: Partial<TaskDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
  }

  function upsertTask(task: Task) {
    setTasks((current) => [task, ...current.filter((item) => item.id !== task.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  }

  async function refreshTasks() {
    const result = await api<{ tasks: Task[]; draft: TaskDraft }>("/api/tasks");
    setTasks(result.tasks);
    return result.tasks;
  }

  async function refreshCodexMeta() {
    const nextMeta = await api<CodexMeta>("/api/codex");
    setMeta(nextMeta);
    showToast("已刷新本地 Codex 数据");
  }

  async function loadRuns(taskId: string | null) {
    if (!taskId) {
      setRuns([]);
      return;
    }
    const result = await api<{ runs: Run[] }>(`/api/tasks/${taskId}/runs`);
    setRuns(result.runs);
  }

  function selectTask(task: Task) {
    setMenuTaskId(null);
    setSelectedId(task.id);
    setDraft(taskToDraft(task));
    setDirty(false);
  }

  function startNewTask() {
    setSelectedId(null);
    setDraft({
      ...emptyDraft,
      model: meta?.defaultModel ?? emptyDraft.model,
      reasoningEffort: (meta?.defaultReasoningEffort as ReasoningEffort) ?? emptyDraft.reasoningEffort
    });
    setRuns([]);
    setDirty(true);
    setMenuTaskId(null);
  }

  async function saveTask() {
    setBusy(true);
    try {
      const result = selectedId
        ? await api<{ task: Task }>(`/api/tasks/${selectedId}`, {
            method: "PATCH",
            body: JSON.stringify(draft)
          })
        : await api<{ task: Task }>("/api/tasks", {
            method: "POST",
            body: JSON.stringify(draft)
          });
      upsertTask(result.task);
      setSelectedId(result.task.id);
      setDraft(taskToDraft(result.task));
      setDirty(false);
      showToast("已保存");
      return result.task;
    } finally {
      setBusy(false);
    }
  }

  async function setTaskStatus(status: TaskStatus, task = selectedTask) {
    if (!task) {
      updateDraft({ status });
      return;
    }

    const currentDraft = task.id === selectedId ? draft : taskToDraft(task);
    const otherChanges = task.id === selectedId
      ? !draftsEqual({ ...currentDraft, status: task.status }, taskToDraft(task))
      : false;
    const previousStatus = task.status;
    setStatusBusy(true);
    setTasks((current) => current.map((item) => (item.id === task.id ? { ...item, status } : item)));
    if (task.id === selectedId) setDraft((current) => ({ ...current, status }));

    try {
      const result = await api<{ task: Task }>(`/api/tasks/${task.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status })
      });
      upsertTask(result.task);
      if (task.id === selectedId) {
        setDraft((current) => ({ ...current, status: result.task.status }));
        setDirty(otherChanges);
      }
      showToast(status === "paused" ? "任务已暂停" : "任务已开启");
    } catch (error) {
      setTasks((current) => current.map((item) => (item.id === task.id ? { ...item, status: previousStatus } : item)));
      if (task.id === selectedId) setDraft((current) => ({ ...current, status: previousStatus }));
      showToast(error instanceof Error ? error.message : "状态更新失败");
    } finally {
      setStatusBusy(false);
    }
  }

  async function runTask(taskId = selectedId) {
    setBusy(true);
    try {
      let nextTaskId = taskId;
      if (!nextTaskId || (nextTaskId === selectedId && dirty)) {
        nextTaskId = (await saveTask()).id;
      }
      const result = await api<{ run: Run }>(`/api/tasks/${nextTaskId}/run`, {
        method: "POST",
        body: JSON.stringify({ payload: {} })
      });
      await Promise.all([
        nextTaskId === selectedId ? loadRuns(nextTaskId) : Promise.resolve(),
        refreshTasks()
      ]);
      showToast("正在创建 Codex 任务");

      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 250));
        const runResult = await api<{ runs: Run[] }>(`/api/tasks/${nextTaskId}/runs`);
        if (nextTaskId === selectedId) setRuns(runResult.runs);
        const currentRun = runResult.runs.find((run) => run.id === result.run.id);
        if (currentRun?.turnId) {
          showToast("任务内容已发送到 Codex");
          break;
        }
        if (currentRun?.status === "failed") {
          showToast(currentRun.error || "发送到 Codex 失败");
          break;
        }
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "运行失败");
    } finally {
      setBusy(false);
    }
  }

  async function removeTask(taskId = selectedId) {
    if (!taskId || !window.confirm("删除这个任务？")) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${taskId}`, { method: "DELETE" });
      const remaining = tasks.filter((task) => task.id !== taskId);
      setTasks(remaining);
      if (selectedId === taskId) {
        const normalizedQuery = query.trim().toLowerCase();
        const nextTask = remaining.find((task) => {
          const matchesFilter = filter === "all" || task.status === filter;
          const haystack = `${task.title} ${task.prompt} ${task.projectPath} ${task.targetThreadId}`.toLowerCase();
          return matchesFilter && (!normalizedQuery || haystack.includes(normalizedQuery));
        });
        setSelectedId(nextTask?.id ?? null);
        setDraft(nextTask ? taskToDraft(nextTask) : {
          ...emptyDraft,
          model: meta?.defaultModel ?? emptyDraft.model,
          reasoningEffort: (meta?.defaultReasoningEffort as ReasoningEffort) ?? emptyDraft.reasoningEffort
        });
        setDirty(!nextTask);
        setRuns([]);
      }
      setMenuTaskId(null);
      showToast("已删除");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  async function copyTriggerUrl() {
    if (!triggerUrl) return;
    await navigator.clipboard.writeText(triggerUrl);
    showToast("已复制触发接口");
  }

  async function openRunThread(run: Run) {
    if (!run.threadId) return;
    setOpeningRunId(run.id);
    try {
      await api<{ ok: true }>(`/api/codex/threads/${encodeURIComponent(run.threadId)}/open`, { method: "POST" });
      showToast("已打开 Codex 会话");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "打开 Codex 会话失败");
    } finally {
      setOpeningRunId(null);
    }
  }

  function changeModel(model: string) {
    const modelMeta = meta?.models.find((item) => item.slug === model);
    const supported = modelMeta?.supportedReasoningEfforts ?? [];
    const nextEffort = supported.length === 0 || supported.includes(draft.reasoningEffort)
      ? draft.reasoningEffort
      : ((modelMeta?.defaultReasoningEffort || supported[0]) as ReasoningEffort);
    updateDraft({ model, reasoningEffort: nextEffort });
  }

  return (
    <main className="shell">
      <section className="task-pane">
        <div className="pane-header">
          <div>
            <h1>已安排的任务</h1>
            <p>通过接口触发 ChatGPT 执行任务</p>
          </div>
          <button className="icon-button" title="新建任务" aria-label="新建任务" onClick={startNewTask}>
            <Plus size={18} />
          </button>
        </div>

        <label className="search-box">
          <Search size={17} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索已安排任务" />
        </label>

        <div className="tabs" role="tablist" aria-label="任务状态筛选">
          <button role="tab" aria-selected={filter === "all"} className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>
            全部
          </button>
          <button role="tab" aria-selected={filter === "enabled"} className={filter === "enabled" ? "active" : ""} onClick={() => setFilter("enabled")}>
            已开启
          </button>
          <button role="tab" aria-selected={filter === "paused"} className={filter === "paused" ? "active" : ""} onClick={() => setFilter("paused")}>
            已暂停
          </button>
        </div>

        <div className="task-list" data-testid="task-list">
          {visibleTasks.length === 0 ? (
            <button className="empty-list" onClick={startNewTask}>
              <Plus size={18} />
              {tasks.length === 0 ? "新建接口触发任务" : "此筛选暂无任务"}
            </button>
          ) : (
            visibleTasks.map((task) => (
              <article key={task.id} className={`task-row ${selectedId === task.id ? "selected" : ""}`} onClick={() => selectTask(task)}>
                <Circle className={`status-dot ${task.status}`} size={14} />
                <div className="task-row-main">
                  <div className="task-row-title">{task.title}</div>
                  <div className="task-row-meta">
                    {statusText(task.lastStatus)}
                    {task.lastRunAt ? ` · ${formatDate(task.lastRunAt)}` : ""}
                    {task.status === "paused" ? " · 已暂停" : ""}
                  </div>
                </div>
                <div className="row-actions" onClick={(event) => event.stopPropagation()}>
                  <button className="icon-button small" title="更多" aria-label={`${task.title} 更多操作`} onClick={() => setMenuTaskId(menuTaskId === task.id ? null : task.id)}>
                    <MoreHorizontal size={16} />
                  </button>
                  {menuTaskId === task.id ? (
                    <div className="menu">
                      <button onClick={() => void runTask(task.id)}>
                        <Play size={15} /> 立即运行
                      </button>
                      <button onClick={() => void setTaskStatus(task.status === "enabled" ? "paused" : "enabled", task)}>
                        {task.status === "enabled" ? <Pause size={15} /> : <Check size={15} />}
                        {task.status === "enabled" ? "暂停" : "开启"}
                      </button>
                      <button className="danger" onClick={() => void removeTask(task.id)}>
                        <Trash2 size={15} /> 删除
                      </button>
                    </div>
                  ) : null}
                </div>
              </article>
            ))
          )}
        </div>
      </section>

      <section className="detail-pane">
        <div className="detail-top">
          <div className="eyebrow">{selectedId ? "Edit" : "New"}</div>
          <button className="icon-button" title="新建任务" aria-label="清空选择并新建任务" onClick={startNewTask}>
            <X size={17} />
          </button>
        </div>

        <label className="field-label">
          已安排任务标题
          <input className="title-input" value={draft.title} onChange={(event) => updateDraft({ title: event.target.value })} />
        </label>

        <textarea
          className="prompt-box"
          value={draft.prompt}
          onChange={(event) => updateDraft({ prompt: event.target.value })}
          placeholder="描述 ChatGPT 应该做什么"
        />

        <div className="section-heading">
          <div className="section-title">详情</div>
          <button className="icon-button tiny" title="刷新本地项目与任务" aria-label="刷新本地项目与任务" onClick={() => void refreshCodexMeta()}>
            <RefreshCcw size={13} />
          </button>
        </div>
        <div className="settings-card">
          <SettingRow label="运行于">
            <Dropdown
              label="运行于"
              value={draft.runTarget}
              options={[
                { value: "new", label: "新任务" },
                { value: "existing", label: "已有任务" }
              ]}
              onChange={(value) => updateDraft({ runTarget: value as RunTarget, targetThreadId: value === "new" ? "" : draft.targetThreadId })}
            />
          </SettingRow>

          <SettingRow label="项目">
            <Dropdown
              label="项目"
              value={draft.projectPath}
              options={projectOptions}
              searchable
              icon={<Folder size={15} />}
              onChange={(value) => updateDraft({ projectPath: value, targetThreadId: "" })}
            />
          </SettingRow>

          {draft.runTarget === "existing" ? (
            <SettingRow label="任务">
              <Dropdown
                label="任务"
                value={draft.targetThreadId}
                options={threadOptions}
                placeholder={draft.projectPath ? "选择该项目中的任务" : "选择已有任务"}
                searchable
                onChange={(value) => updateDraft({ targetThreadId: value })}
              />
            </SettingRow>
          ) : null}

          <SettingRow label="模型">
            <Dropdown label="模型" value={draft.model} options={modelOptions} onChange={changeModel} />
          </SettingRow>

          <SettingRow label="推理">
            <Dropdown
              label="推理"
              value={draft.reasoningEffort}
              options={effortOptions}
              onChange={(value) => updateDraft({ reasoningEffort: value as ReasoningEffort })}
            />
          </SettingRow>

          <SettingRow label="状态">
            <button
              className={`status-switch ${draft.status === "enabled" ? "on" : ""}`}
              role="switch"
              aria-checked={draft.status === "enabled"}
              disabled={statusBusy}
              onClick={() => void setTaskStatus(draft.status === "enabled" ? "paused" : "enabled")}
            >
              <span className="switch-track" aria-hidden="true"><span /></span>
              <span>{draft.status === "enabled" ? "已开启" : "已暂停"}</span>
            </button>
          </SettingRow>

          <SettingRow label="密钥">
            <input value={draft.triggerSecret} onChange={(event) => updateDraft({ triggerSecret: event.target.value })} placeholder="无" />
          </SettingRow>
        </div>

        <div className="section-title">触发接口</div>
        <div className="trigger-card">
          <code>{triggerUrl || "保存任务后生成"}</code>
          <button className="icon-button small" title="复制" aria-label="复制触发接口" disabled={!triggerUrl} onClick={() => void copyTriggerUrl()}>
            <Clipboard size={15} />
          </button>
        </div>

        <div className="detail-actions">
          <button className="primary" disabled={busy || !dirty} onClick={() => void saveTask().catch((error) => showToast(error.message))}>
            保存
          </button>
          <button className="secondary" disabled={busy} onClick={() => void runTask()}>
            <Play size={15} />
            立即运行
          </button>
          {selectedId ? (
            <button className="secondary danger" title="删除任务" aria-label="删除任务" disabled={busy} onClick={() => void removeTask()}>
              <Trash2 size={15} />
            </button>
          ) : null}
        </div>

        <div className="history-head">
          <div className="section-title">运行记录</div>
          <button
            className="icon-button small"
            title="刷新运行记录"
            aria-label="刷新运行记录"
            onClick={() => void Promise.all([loadRuns(selectedId), refreshTasks()]).catch((error) => showToast(error.message))}
          >
            <RefreshCcw size={14} />
          </button>
        </div>
        <div className="run-list">
          {runs.length === 0 ? (
            <div className="run-empty">暂无运行记录</div>
          ) : (
            runs.slice(0, 8).map((run) => (
              <button
                key={run.id}
                type="button"
                className="run-row"
                disabled={!run.threadId || openingRunId === run.id}
                title={run.threadId ? "打开对应的 Codex 会话" : "该历史记录没有 Codex 会话 ID"}
                onClick={() => void openRunThread(run)}
              >
                <span className={`run-pill ${runStatusClass(run.status)}`}>{statusText(run.status)}</span>
                <span>{formatDate(run.createdAt)}</span>
                <span>{formatDuration(run.durationMs)}</span>
                {run.threadId ? <span>Codex {run.threadId.slice(0, 8)}</span> : <span>无会话</span>}
                {run.threadId ? <ArrowUpRight className="run-link-icon" size={15} aria-hidden="true" /> : null}
              </button>
            ))
          )}
        </div>

        <div className="codex-meta">
          <span>{meta?.loginStatus || "读取 Codex 状态中"}</span>
          <span>{meta?.version || ""}</span>
        </div>
      </section>

      {toast ? <div className="toast" role="status">{toast}</div> : null}
    </main>
  );
}

function SettingRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="setting-row">
      <span>{label}</span>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function Dropdown({
  label,
  value,
  options,
  placeholder = "请选择",
  searchable = false,
  icon,
  onChange
}: {
  label: string;
  value: string;
  options: SelectOption[];
  placeholder?: string;
  searchable?: boolean;
  icon?: React.ReactNode;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [menuQuery, setMenuQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const selected = options.find((option) => option.value === value);
  const filteredOptions = useMemo(() => {
    const normalized = menuQuery.trim().toLowerCase();
    if (!normalized) return options;
    return options.filter((option) => `${option.label} ${option.description ?? ""}`.toLowerCase().includes(normalized));
  }, [menuQuery, options]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  return (
    <div className={`dropdown ${open ? "open" : ""}`} ref={rootRef}>
      <button
        className="dropdown-trigger"
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={`dropdown-${label}`}
        onClick={() => {
          setMenuQuery("");
          setOpen((current) => !current);
        }}
      >
        {icon ? <span className="dropdown-icon">{icon}</span> : null}
        <span className={selected ? "" : "placeholder"}>{selected?.label ?? placeholder}</span>
        <ChevronDown size={14} />
      </button>
      {open ? (
        <div className="dropdown-menu" role="listbox" aria-label={`${label}选项`}>
          {searchable && options.length > 7 ? (
            <label className="dropdown-search">
              <Search size={14} />
              <input autoFocus value={menuQuery} onChange={(event) => setMenuQuery(event.target.value)} placeholder={`搜索${label}`} />
            </label>
          ) : null}
          <div className="dropdown-options">
            {filteredOptions.length === 0 ? <div className="dropdown-empty">没有匹配项</div> : null}
            {filteredOptions.map((option) => (
              <button
                key={option.value || "__empty"}
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={`dropdown-option ${option.value === value ? "selected" : ""}`}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                <span className="option-check">{option.value === value ? <Check size={14} /> : null}</span>
                <span className="option-copy">
                  <span>{option.label}</span>
                  {option.description ? <small>{option.description}</small> : null}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
