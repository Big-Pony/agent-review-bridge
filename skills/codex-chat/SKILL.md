---
name: codex-chat
description: 与本地 Codex 对话并增量接收其输出。当用户要求"问问 Codex""让 Codex 看一下""和 Codex 讨论""把这个问题交给 Codex"或需要 Codex 的第二意见时使用。本 skill 在后台启动 codex exec --json,事件实时写入文件,可用 read 按偏移增量读取(不必等整轮结束),并用原 thread 续聊。
metadata:
  version: "1.0.0"
  date: "2026-12-14"
---

# codex-chat — 和 Codex 对话

用本机 `codex`(ChatGPT 订阅登录)跑一轮任务,事件实时落盘,你可以边跑边读增量;续聊沿用原 thread,上下文自动保留。

> **为什么需要脚本**:你的 shell 工具是同步返回的,拿不到实时流。所以这里把 Codex 放到后台,事件写进 `events.jsonl`,你用 `read` 按偏移读取新增部分——这就是"增量接收"。

## 脚本位置

本 skill 目录下的 `scripts/codex-chat.mjs`,下面用 `$S` 表示其绝对路径:

```sh
S="$(dirname "$0")/scripts/codex-chat.mjs"   # 实际使用时替换为当前 skill 的绝对路径
```

## 工作流程

### 1. 开一轮

```sh
node "$S" start --cwd "<项目绝对目录>" --prompt "<完整任务/问题>" [--model gpt-6.3-astra] [--effort medium] [--write]
```

- 立即返回 `run`(会话目录)、`pid`、`model`、`effort`、`sandbox`
- **默认只读沙箱**(`read-only`)——纯咨询/评审用默认即可;任务需要改文件时加 `--write`(等同 `danger-full-access`)
- 默认模型 `gpt-6.3-astra`、思考档 `medium`;可用 `--model`/`--effort` 覆盖
- 把 `run` 目录记住,后面都用它

### 2. 增量读取

```sh
node "$S" read --run "<run>" --offset <上次返回的 next_offset>
```

返回 JSON:`next_offset`、`status`、`thread_id`、`answer`、`error`、`events`。

- **每次只返回自上次 offset 以来的新事件**,把 `next_offset` 存下来下次用
- `events` 是摘要行:`THREAD <id>`、`TURN started`、`ITEM started: command_execution`、`CMD exit=0`、`ANSWER: ...`、`DONE`、`FAILED: ...`
- `status`:`running` / `completed` / `failed`
- 轮询间隔建议 3–10 秒;任务简单时通常第一次就能拿到 `DONE`
- **不要**重复 `say`/`start` 来"催"——同一轮只有一次进程

### 3. 取最终答复

```sh
node "$S" answer --run "<run>"
```

返回本轮完整答复(逐字,不截断)。`status=completed` 时退出码 0,否则 3。

### 4. 续聊

```sh
node "$S" say --run "<run>" --prompt "<新问题>"
```

- 用原 `thread_id` 执行 `codex exec resume`,**只发送新问题**,历史由 Codex 原生会话维护
- 上一轮未结束时会拒绝(先 `read` 到 `DONE`)

### 5. 收尾

```sh
node "$S" status --run "<run>"   # 状态 + thread id + 进程是否存活
node "$S" list                   # 最近 20 个会话
```

## 给用户的反馈方式

- 启动后先告诉用户:"已交给 Codex,正在后台处理,我会边跑边读"——不要只说"已派发"就结束
- 期间可以汇报增量进展(例如 Codex 执行了哪些命令)
- 完成后转述答复要点;需要原文时读 `answer`
- Codex 失败时如实说明 `error`,不要静默重试或编造结果

## 重要限制

- **文本增量粒度**:本 skill 用 `codex exec --json`,属于**事件级增量**——工具调用等事件实时可见,但 Codex 的答复正文是整条 `agent_message` 在结束时一次性到达。若需要**逐字**流式,改用 `codex app-server --stdio` 的 `item/agentMessage/delta`(需长连接 JSON-RPC,本脚本未包含)。
- **登录**:使用本机 `codex login` 的订阅;不需要也不接受 API key 配置。
- **模型 400**:若模型被账户拒绝(`model_not_found`),脚本会如实报错;换一个可用模型重试(如 `--model gpt-6.3-astra`)。旧版 codex CLI(<0.177.3)不认识该模型,先 `codex update`。
- **并发**:同一 `run` 一次只能跑一轮;不同 `run` 可并行。

## 与前缀匹配的示例

用户:"帮我问问 Codex 这个设计有没有问题,方案是……"

1. `start --cwd "$PWD" --prompt "请评审以下设计……(完整材料)"`
2. 每 3–5 秒 `read --offset`,直到 `status=completed`
3. `answer` 取全文,向用户转述;如用户追问 → `say --run "<run>" --prompt "<追问>"` → 回到第 2 步
