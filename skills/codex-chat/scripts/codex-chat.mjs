#!/usr/bin/env node
/**
 * codex-chat — 与 Codex 对话的后台运行器(供 skill 使用)。
 *
 * 每次发言是一个独立的 `codex exec --json` 进程(detached),事件实时写入
 * <run>/events.jsonl;调用方用 read 子命令按字节偏移增量读取,不必等整轮结束。
 *
 * 子命令:
 *   start --cwd DIR --prompt TEXT [--model M] [--effort E] [--label L] [--write]
 *   say   --run DIR --prompt TEXT          # 在原 thread 上续聊(exec resume)
 *   read  --run DIR [--offset N] [--peek]  # 打印自 offset 起的新事件, 返回 next_offset
 *   answer --run DIR                       # 只打印本轮最终答复
 *   status --run DIR                       # 状态 JSON
 *   list                                   # 最近会话
 *
 * 退出码: 0 正常; 2 参数错误; 3 运行失败。
 */
import { spawn } from "node:child_process";
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync,
  readFileSync, readdirSync, statSync, writeFileSync, readSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(os.homedir(), ".codex-chat");
const DEFAULT_MODEL = process.env.CODEX_CHAT_MODEL?.trim() || "gpt-6.3-astra";
const DEFAULT_EFFORT = process.env.CODEX_CHAT_EFFORT?.trim() || "medium";

function die(msg, code = 2) { console.error(msg); process.exit(code); }
function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(`--${name}`); }

function resolveCodex() {
  const cands = [
    process.env.CODEX_CHAT_BIN,
    path.join(os.homedir(), ".local/bin/codex"),
    path.join(os.homedir(), ".codex/packages/standalone/current/bin/codex"),
    "/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/usr/bin/codex",
  ].filter(Boolean);
  for (const c of cands) if (existsSync(c)) return c;
  return "codex";
}

function readMeta(run) {
  try { return JSON.parse(readFileSync(path.join(run, "meta.json"), "utf8")); }
  catch { die(`不是有效的 run 目录: ${run}`); }
}

/** 从 events.jsonl 提取 thread id / 本轮状态 / 本轮最终答复 */
function scanEvents(run) {
  const eventsPath = path.join(run, "events.jsonl");
  let threadId = null, status = "running", answer = null, error = null, lastTurn = null;
  if (!existsSync(eventsPath)) return { threadId, status, answer, error };
  for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let e; try { e = JSON.parse(t); } catch { continue; }
    if (e.type === "thread.started" && e.thread_id) threadId = String(e.thread_id);
    else if (e.type === "turn.started") { status = "running"; error = null; }
    else if (e.type === "turn.completed") { status = "completed"; lastTurn = e; }
    else if (e.type === "turn.failed") { status = "failed"; error = e.error?.message ?? "turn failed"; }
    else if (e.type === "error") {
      const m = typeof e.message === "string" ? e.message : (e.error?.message ?? "");
      if (m && !/reconnecting/i.test(m)) { status = "failed"; error = m; }
    } else if (e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string") {
      answer = e.item.text;
    }
  }
  return { threadId, status, answer, error };
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function launch({ run, prompt, threadId, model, effort, cwd, sandbox }) {
  const codex = resolveCodex();
  const args = threadId
    ? ["exec", "resume", threadId, "--json", "-m", model, "-c", `model_reasoning_effort="${effort}"`,
       "-c", `sandbox_mode="${sandbox}"`, "--skip-git-repo-check", "-"]
    : ["exec", "--json", "-s", sandbox, "-C", cwd, "-m", model, "-c", `model_reasoning_effort="${effort}"`,
       "--skip-git-repo-check", "-"];
  const eventsFd = openSync(path.join(run, "events.jsonl"), "a");
  const errFd = openSync(path.join(run, "stderr.log"), "a");
  const child = spawn(codex, args, {
    cwd,
    detached: true,
    stdio: ["pipe", eventsFd, errFd],
    env: process.env,
  });
  closeSync(eventsFd); closeSync(errFd);
  child.stdin.write(prompt);
  child.stdin.end();
  child.unref();
  writeFileSync(path.join(run, "pid"), String(child.pid));
  return child.pid;
}

const cmd = process.argv[2];
if (cmd === "start") {
  const cwd = arg("cwd", process.cwd());
  const prompt = arg("prompt");
  if (!prompt) die("缺少 --prompt");
  if (!existsSync(cwd)) die(`工作目录不存在: ${cwd}`);
  const label = (arg("label") || "chat").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 30);
  const run = path.join(ROOT, `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}`);
  mkdirSync(run, { recursive: true });
  const meta = {
    cwd, model: arg("model", DEFAULT_MODEL), effort: arg("effort", DEFAULT_EFFORT),
    sandbox: flag("write") ? "danger-full-access" : "read-only",
    created_at: new Date().toISOString(),
  };
  writeFileSync(path.join(run, "meta.json"), JSON.stringify(meta, null, 2));
  const pid = launch({ run, prompt, threadId: null, ...meta });
  console.log(JSON.stringify({ run, pid, ...meta }, null, 2));
  process.exit(0);
}

if (cmd === "say") {
  const run = arg("run");
  const prompt = arg("prompt");
  if (!run || !prompt) die("用法: say --run DIR --prompt TEXT");
  const meta = readMeta(run);
  const { threadId, status } = scanEvents(run);
  if (!threadId) die("该 run 还没有 thread id(首轮可能尚未开始或失败),请稍后重试");
  if (status === "running" && pidAlive(Number(readFileSync(path.join(run, "pid"), "utf8").trim()))) {
    die("上一轮仍在运行,先 read 等它结束再 say");
  }
  const pid = launch({ run, prompt, threadId, model: meta.model, effort: meta.effort, cwd: meta.cwd, sandbox: meta.sandbox });
  console.log(JSON.stringify({ run, pid, thread_id: threadId, status: "running" }, null, 2));
  process.exit(0);
}

if (cmd === "read") {
  const run = arg("run");
  if (!run) die("用法: read --run DIR [--offset N]");
  const offset = Number(arg("offset", "0"));
  const eventsPath = path.join(run, "events.jsonl");
  let chunk = "";
  let nextOffset = offset;
  if (existsSync(eventsPath)) {
    const size = statSync(eventsPath).size;
    if (offset > size) nextOffset = 0; // 文件被截断/新建,从头读
    const len = Math.max(0, size - nextOffset);
    if (len > 0) {
      const buf = Buffer.alloc(len);
      const fd = openSync(eventsPath, "r");
      readSync(fd, buf, 0, len, nextOffset);
      closeSync(fd);
      const text = buf.toString("utf8");
      const lastNl = text.lastIndexOf("\n");
      if (lastNl >= 0) {
        chunk = text.slice(0, lastNl + 1);
        nextOffset += Buffer.byteLength(chunk, "utf8");
      }
    }
  }
  const out = [];
  for (const line of chunk.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let e; try { e = JSON.parse(t); } catch { continue; }
    const item = e.item ?? {};
    if (e.type === "thread.started") out.push(`THREAD ${e.thread_id}`);
    else if (e.type === "turn.started") out.push("TURN started");
    else if (e.type === "item.started") out.push(`ITEM started: ${item.type ?? "?"}`);
    else if (e.type === "item.completed") {
      if (item.type === "agent_message") out.push(`ANSWER:\n${item.text ?? ""}`);
      else if (item.type === "command_execution") out.push(`CMD exit=${item.exit_code ?? "?"}`);
      else if (item.type === "error") out.push(`ITEM ERROR: ${item.message ?? ""}`);
      else out.push(`ITEM completed: ${item.type ?? "?"}`);
    } else if (e.type === "turn.completed") out.push("DONE");
    else if (e.type === "turn.failed") out.push(`FAILED: ${e.error?.message ?? ""}`);
    else if (e.type === "error") out.push(`ERROR: ${e.message ?? e.error?.message ?? ""}`);
  }
  const { status, answer, error, threadId } = scanEvents(run);
  console.log(JSON.stringify({ next_offset: nextOffset, status, thread_id: threadId, error, answer, events: out }, null, 2));
  process.exit(0);
}

if (cmd === "answer") {
  const run = arg("run");
  if (!run) die("用法: answer --run DIR");
  const { status, answer, error, threadId } = scanEvents(run);
  console.log(JSON.stringify({ status, thread_id: threadId, answer, error }, null, 2));
  process.exit(status === "completed" ? 0 : 3);
}

if (cmd === "status") {
  const run = arg("run");
  if (!run) die("用法: status --run DIR");
  const meta = readMeta(run);
  const { status, threadId, error } = scanEvents(run);
  const pid = Number(readFileSync(path.join(run, "pid"), "utf8").trim());
  const alive = pidAlive(pid);
  console.log(JSON.stringify({ run, ...meta, thread_id: threadId, status: status === "running" && !alive ? "failed" : status, error: status === "running" && !alive ? "进程已退出但未收到 turn.completed" : error, pid, pid_alive: alive }, null, 2));
  process.exit(0);
}

if (cmd === "list") {
  if (!existsSync(ROOT)) { console.log("[]"); process.exit(0); }
  const dirs = readdirSync(ROOT).map((d) => path.join(ROOT, d)).filter((d) => statSync(d).isDirectory());
  dirs.sort().reverse();
  const out = dirs.slice(0, 20).map((run) => {
    let meta = {}; try { meta = readMeta(run); } catch { /* skip */ }
    const { status, threadId } = scanEvents(run);
    return { run, cwd: meta.cwd, model: meta.model, status, thread_id: threadId };
  });
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

console.log(`codex-chat — 与 Codex 对话(后台运行 + 增量读取)

  start  --cwd DIR --prompt TEXT [--model M] [--effort E] [--label L] [--write]
  say    --run DIR --prompt TEXT
  read   --run DIR [--offset N]
  answer --run DIR
  status --run DIR
  list

默认模型 ${DEFAULT_MODEL},思考档 ${DEFAULT_EFFORT};默认只读沙箱,--write 才允许改文件。`);
process.exit(cmd ? 2 : 0);
