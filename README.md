# ChatGPT 任务钩子服务

本地自用的“接口触发版已安排任务”。页面风格参考 ChatGPT/Codex 的已安排任务面板，但任务不会按固定时间运行，而是由 HTTP 接口触发。
UI 与 ChatGPT 一致，运行在 ChatGPT 右侧浏览器，随着ChatGPT一起启动

<img width="1093" height="1064" alt="image" src="https://github.com/user-attachments/assets/d2a0f806-8c83-46b5-b595-f66a3d7e9df6" />

## 快捷启动
git clone后，直接让ChatGPT启动项目

## 手动启动

```bash
npm install
npm run dev
```

服务默认绑定 `127.0.0.1:5173`，如果端口被占用会自动尝试后续端口。

## 常驻启动

本机已注册 macOS LaunchAgent：

```text
~/Library/LaunchAgents/com.baiding.chatgpt-task-hook-service.plist
```

它会在用户登录后自动启动，异常退出后自动重启，并固定监听 `http://127.0.0.1:5175/`。因此打开 ChatGPT/Codex 时无需再手动启动本项目。

查看状态或立即重启：

```bash
launchctl print gui/$(id -u)/com.baiding.chatgpt-task-hook-service
launchctl kickstart -k gui/$(id -u)/com.baiding.chatgpt-task-hook-service
```

常驻日志位于 `data/service.stdout.log` 和 `data/service.stderr.log`。

## 任务执行

任务保存的是一段要发送给 Codex/ChatGPT 的 prompt，并可配置模型、推理强度、项目路径和运行目标。

- `新任务`：创建一个持久化 Codex 任务，在 Codex 桌面端中打开它，再通过和手动发送相同的桌面端通道投递 prompt。
- `已有任务`：续接所选的真实 Codex 任务，并在该任务中投递新的 turn。
- `项目`：自动读取 ChatGPT/Codex 桌面端保存的本地项目，并作为 Codex 的工作目录；为空时使用本服务所在目录。
- `已有任务`：按所选项目读取本地 Codex 近期任务，可搜索后指定继续执行。

运行时需要 Codex 桌面端可用；服务会尝试通过深层链接启动并打开目标任务。投递使用完全访问模式，以便任务能像在桌面端手动发送时一样操作本地文件、网络和右侧内置浏览器。请只在本机使用，并为对外触发的任务设置密钥。

每次运行都会保存 Codex 返回的 `threadId` 和 `turnId`，并从 Codex 会话事件跟踪真实的完成状态与最终回复。实际执行历史仍由 Codex 桌面端管理。

触发接口：

```bash
curl -X POST http://127.0.0.1:5173/api/tasks/<task_id>/trigger \
  -H 'Content-Type: application/json' \
  -d '{"source":"webhook","data":{}}'
```

如果任务设置了密钥，可用 `Authorization: Bearer <secret>` 或 `?token=<secret>` 触发。

## 接口参数

任务描述可以使用 `{{字段名}}` 占位符。POST JSON 中的任意字段都可用于替换，并支持通过点语法读取嵌套字段。

例如任务描述：

```text
发布以下内容：{{content}}
发布到：{{target.channel}}
```

触发请求：

```bash
curl -X POST http://127.0.0.1:5173/api/tasks/<task_id>/trigger \
  -H 'Content-Type: application/json' \
  -d '{"content":"这是内容","target":{"channel":"X"}}'
```

字符串会直接插入，数字、布尔值、对象和数组会按 JSON 插入。占位符缺少对应参数时接口返回 `400`；未被占位符使用的字段仍会作为“接口触发载荷”附加到任务描述末尾。

## 验证

```bash
npm run build
npm run test:smoke
```

冒烟测试使用临时数据、假 Codex `app-server` 和假桌面端 IPC，会校验项目归属、创建/续接任务、桌面端 turn 投递与运行记录，不会消耗模型额度。

## 数据

本地数据默认写入 `data/`：

- `data/tasks.json`：任务定义
- `data/runs.json`：运行记录
