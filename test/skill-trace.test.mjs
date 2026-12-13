import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { zstdCompressSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../plugins/skill-trace/codex-skills.mjs", import.meta.url));
const now = new Date().toISOString();
const before = new Date(Date.now() - 10 * 86400000).toISOString();
const event = (type, payload, timestamp = now) => JSON.stringify({ timestamp, type, payload });
const session = (id, source) => event("session_meta", { id, source });
const turn = (id, root, ts) =>
  event("event_msg", { type: "task_started", turn_id: id, root_turn_id: root }, ts);
const response = (payload) => event("response_item", payload);
const header = (name) =>
  "---\nname: " + name + "\ndescription: Used in tests\n---\nRead the document.";
function read(name, { success = true, verb = "cat", ts = now } = {}) {
  return event(
    "event_msg",
    {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        command: ["sh", "-c", verb + " /skills/" + name + "/SKILL.md"],
        status: success ? "completed" : "failed",
        exit_code: success ? 0 : 1,
        aggregated_output: header(name),
      },
    },
    ts,
  );
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-trace-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = (name, lines, compressed = false) => {
    const target = path.join(dir, compressed ? "archived_sessions" : "sessions");
    fs.mkdirSync(target, { recursive: true });
    const contents = lines.join("\n") + "\n";
    fs.writeFileSync(
      path.join(target, name + ".jsonl" + (compressed ? ".zst" : "")),
      compressed ? zstdCompressSync(contents) : contents,
    );
  };
  fs.writeFileSync(
    path.join(dir, "session_index.jsonl"),
    JSON.stringify({ id: "aa1", thread_name: "示例对话" }),
  );
  const injection = response({
    type: "message",
    role: "user",
    content: [
      {
        text: "<skill>\n<name>alpha</name>\n<path>/skills/alpha/SKILL.md</path>\nRead it.\n</skill>",
      },
    ],
  });
  store("main", [
    session("aa1"),
    turn("first"),
    event("event_msg", {
      type: "item_completed",
      item: { type: "UserMessage", content: [{ text: "检查这份示例文档" }] },
    }),
    response({
      type: "message",
      role: "developer",
      content: [{ text: "- fake (file: /skills/fake/SKILL.md)" }],
    }),
    read("alpha"),
    read("alpha"),
    injection,
    read("failed", { success: false }),
    read("listed", { verb: "ls" }),
    read("searched", { verb: "rg" }),
    turn("second"),
    turn("third"),
    response({ type: "custom_tool_call", call_id: "call-1", input: "cat /skills/beta/SKILL.md" }),
    response({ type: "custom_tool_call_output", call_id: "wrong-id", output: header("beta") }),
    response({
      type: "custom_tool_call_output",
      call_id: "call-1",
      output: [{ text: header("Beta") }],
    }),
  ]);
  store(
    "child",
    [
      session("bb1", { subagent: { thread_spawn: { parent_thread_id: "aa1" } } }),
      turn("first"),
      injection,
      turn("child-turn", "third"),
      read("gamma"),
      turn("legacy", null, before),
      read("delta", { ts: before }),
    ],
    true,
  );
  store("another", [session("aa2"), turn("another-turn")]);
  const run = (args, input = "") =>
    spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, CODEX_HOME: dir, CODEX_THREAD_ID: "aa1" },
      encoding: "utf8",
      input,
      timeout: 15000,
    });
  const output = (args, input) => {
    const result = run(args, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  return { run, output };
}

test("去掉重复读取和继承的历史，排除目录、搜索、清单及失败操作", (t) => {
  const { output } = fixture(t);
  const csv = output(["--csv"]);
  assert.equal(csv.split("\n").length, 5);
  assert.equal((csv.match(/"alpha"/g) || []).length, 1);
  assert.match(csv, /注入\+读取/);
  assert.doesNotMatch(csv, /failed|fake|listed|searched|检查这份/);
  assert.match(csv, /"Beta"/);
  assert.match(csv, /"gamma".*"3","子代理"/);
  assert.match(csv, /"delta".*"未定位","子代理"/);
});
test("对话链接、当前线程、日期过滤和模糊前缀", (t) => {
  const { output, run } = fixture(t);
  assert.match(output(["--list"]), /aa1 示例对话/);
  const text = output(["--current"]);
  assert.equal(text, output(["--session", "codex://threads/aa1?view=review"]));
  assert.match(text, /第 2 轮.*未检出新的技能加载/);
  assert.match(text, /第 3 轮.*子代理读取 gamma/);
  assert.doesNotMatch(output(["--session", "aa1", "--days", "2", "--report"]), /delta/);
  assert.notEqual(run(["--session", "aa"]).status, 0);
  assert.notEqual(run(["--days", "0"]).status, 0);
});
test("MCP 提供侧栏与对话入口，提问摘录只返回给面板", (t) => {
  const { output } = fixture(t);
  const rootUri = fs.readFileSync(cli, "utf8").match(/ui:\/\/skill-trace\/[\w-]+/)[0];
  const requests = [
    ["initialize", { protocolVersion: "2025-11-25" }],
    ["tools/list", {}],
    ["resources/read", { uri: rootUri }],
    ["tools/call", { name: "skill_trace", arguments: {} }],
    ...[false, true].map((preview) => [
      "tools/call",
      { name: "skill_trace_read", arguments: { id: "aa1", preview } },
    ]),
  ].map(([method, params], id) => JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  const results = output(["--mcp"], requests.join("\n") + "\n")
    .split("\n")
    .map((l) => JSON.parse(l).result);
  assert.equal(results.length, requests.length);
  const [init, listed, resource, opened, hidden, visible] = results;
  assert.ok(init.capabilities.resources);
  const meta = listed.tools[0]._meta;
  assert.deepEqual(meta.ui.visibility, ["app"]);
  assert.equal(meta.ui.resourceUri, rootUri);
  assert.deepEqual(meta["openai/ui"].entrypoints.map((x) => x.type).sort(), ["global", "thread"]);
  const html = resource.contents[0].text;
  assert.match(html, /id="preview"[^>]+checked/);
  assert.doesNotMatch(html, /__IS_MCP__/);
  assert.ok(opened.content.length);
  assert.equal(hidden._meta.trace.view.turns[0].preview, "");
  assert.equal(visible._meta.trace.view.turns[0].preview, "检查这份示例文档");
  assert.doesNotMatch(JSON.stringify(visible.content), /检查这份/);
});
