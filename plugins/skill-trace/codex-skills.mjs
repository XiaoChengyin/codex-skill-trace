#!/usr/bin/env node
// Codex 技能记录。只读本机日志，无第三方依赖。不执行记录中的任何命令。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import readline from "node:readline";
import http from "node:http";
import { randomBytes } from "node:crypto";

const help = `node codex-skills.mjs [选项]
  --list                 列出本机对话标题和会话 ID
  --current              查看启动命令的 Codex 对话（需要 CODEX_THREAD_ID）
  --session ID或对话链接  查看指定对话的技能及逐轮记录，可用唯一 ID 前缀
  --panel                在本机启动可搜索的对话面板，可搭配 --session
  --days N               汇总最近 N 个自然日，含今天
  --report 或 --csv       输出 Markdown 汇总或逐轮 CSV
无参数时汇总全部技能。只读 CODEX_HOME（默认 ~/.codex）下的会话和归档记录。
Mac 上按 ⌘⌥L 复制对话链接。外部终端可用 --list 查找会话。`;
function fail(message) {
  console.error(message);
  process.exit(1);
}
const args = process.argv.slice(2);
let days = 0,
  filter = "",
  mode = "summary";
function lookup(value = "") {
  const clean = value
    .trim()
    .toLowerCase()
    .replace(/^codex:\/\/threads\//, "")
    .split(/[?#]/)[0]
    .replace(/\/$/, "");
  return /^[a-f0-9-]+$/.test(clean) ? clean : "";
}
while (args.length) {
  const arg = args.shift();
  if (arg === "--help" || arg === "-h") {
    console.log(help);
    process.exit(0);
  } else if (arg === "--days") {
    days = Number(args.shift());
    if (!Number.isSafeInteger(days) || days < 1 || days > 36500)
      fail("--days 需要 1 至 36500 的整数");
  } else if (arg === "--session" || arg === "--current") {
    filter = lookup(arg === "--current" ? process.env.CODEX_THREAD_ID : args.shift());
    if (!filter) fail("未找到会话 ID。请用 --list 查询，或在 --session 后粘贴对话链接。");
  } else if (
    ["--csv", "--report", "--panel", "--list", "--mcp"].includes(arg) &&
    mode === "summary"
  )
    mode = arg.slice(2);
  else fail(help);
}
if (days && ["panel", "list", "mcp"].includes(mode))
  fail("面板和对话列表保留全部轮次。请在命令行汇总中使用 --days。");
if (typeof zlib.createZstdDecompress !== "function") {
  fail("当前 Node.js 缺少 Zstandard 支持，请使用 Node.js 24 或更高版本。");
}
const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const start = new Date();
start.setHours(0, 0, 0, 0);
start.setDate(start.getDate() - days + 1);
const since = days ? start.getTime() : 0;
const pad = (n) => String(n).padStart(2, "0");
function time(ms) {
  const d = new Date(ms);
  return (
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    " " +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
}
function clean(s, n = 72) {
  return String(s || "")
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n);
}
function inventory() {
  const files = [];
  for (const part of ["sessions", "archived_sessions"]) {
    const dir = path.join(home, part);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      if (/\.jsonl(?:\.zst)?$/.test(f)) files.push(path.join(dir, f));
    }
  }
  return files.sort();
}
function indexes() {
  const titles = new Map(),
    f = path.join(home, "session_index.jsonl");
  if (fs.existsSync(f))
    for (const l of fs.readFileSync(f, "utf8").split("\n")) {
      try {
        const item = JSON.parse(l);
        if (item.id && item.thread_name) titles.set(item.id, clean(item.thread_name));
      } catch {}
    }
  return titles;
}
function note(ctx, skill, source) {
  if (!ctx.id || !ctx.turn || !ctx.ms || !/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,100}$/u.test(skill))
    return;
  const key = ctx.turn + "|" + skill;
  let r = ctx.hits.get(key);
  if (!r) {
    r = { id: ctx.id, turn: ctx.turn, ms: ctx.ms, skill, sources: new Set(), events: {} };
    ctx.hits.set(key, r);
  }
  r.sources.add(source);
  r.events[source] = Math.min(ctx.ms, r.events[source] || Infinity);
  r.ms = Math.min(r.ms, ctx.ms);
}
function textOf(value) {
  if (Array.isArray(value)) return value.map((t) => t?.text || "").join("\n");
  return typeof value === "string" ? value : value?.text || "";
}
// 要求工具直接读取了具体技能文件，且结果里有该技能的元数据，排除目录、搜索和示例。
function candidates(code) {
  if (typeof code !== "string" || !code.includes("SKILL.md")) return [];
  const names = new Set();
  for (const line of code.replaceAll("\\n", "\n").split(/[\n;]|&&|\|\|/)) {
    if (
      !/\b(?:cat|sed|head|more|less|bat|nl|Get-Content|readFileSync|readFile|read_file|read_text)\b/.test(
        line,
      )
    )
      continue;
    for (const m of line.matchAll(/([\p{L}\p{N}_.:-]+)[/\\]+SKILL\.md\b/gu)) names.add(m[1]);
  }
  return [...names];
}
function returned(ctx, names, output) {
  if (!names.length || !output) return;
  const contents = textOf(output)
    .replaceAll("\\n", "\n")
    .replaceAll("\r", "")
    .replaceAll('\\"', '"');
  for (const m of contents.matchAll(
    /---[ \t]*\n(?=(?:name|description|metadata|license):)([\s\S]{1,8192}?)\n---/g,
  )) {
    const header = m[1];
    const skill = header.match(/^name:[ \t]*["']?([\p{L}\p{N}_.:-]+)["']?[ \t]*$/mu)?.[1];
    if (!skill || !/^description:/m.test(header)) continue;
    const key = skill.toLowerCase();
    if (
      names.some(
        (n) =>
          [key, key.split(":").at(-1)].includes(n.toLowerCase()) ||
          key.endsWith("-" + n.toLowerCase()),
      )
    )
      note(ctx, skill, "读取");
  }
}
async function scan(file) {
  const raw = fs.createReadStream(file);
  const input = file.endsWith(".zst") ? raw.pipe(zlib.createZstdDecompress()) : raw;
  if (input !== raw) raw.on("error", (e) => input.destroy(e));
  const pending = new Map();
  let id, turn;
  const record = { turns: new Map(), hits: new Map(), errors: 0, stamp: 0 };
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (
      !/SKILL\.md|<skill>|"type"\s*:\s*"(?:session_meta|turn_context|task_started|UserMessage|custom_tool_call_output|function_call_output)"/.test(
        line,
      )
    )
      continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      record.errors++;
      continue;
    }
    const p = rec.payload || {},
      ms = Date.parse(rec.timestamp);
    if (rec.type === "session_meta") {
      if (!id && p.id) {
        id = p.id;
        record.id = id;
        record.hidden = !!p.source?.subagent && !p.source.subagent.thread_spawn;
        record.stamp = ms || 0;
        if (record.hidden) {
          input.destroy();
          raw.destroy();
          break;
        }
        const parent = p.source?.subagent?.thread_spawn?.parent_thread_id;
        record.parent = parent;
      }
      continue;
    }
    if (rec.type === "turn_context" || (rec.type === "event_msg" && p.type === "task_started")) {
      turn = p.turn_id || turn;
      if (turn && !record.turns.has(turn)) {
        record.turns.set(turn, {
          turn,
          ms,
          root: p.root_turn_id || p.turn_attribution?.root_turn_id,
          parent: p.turn_attribution?.parent_turn_id,
          preview: "",
        });
        record.stamp = Math.max(record.stamp, ms || 0);
      }
      continue;
    }
    if (!id || !ms) continue;
    const ctx = { id, turn: p.turn_id || turn, ms, hits: record.hits };
    if (p.item?.type === "UserMessage") {
      const at = record.turns.get(ctx.turn);
      if (at && !at.preview) {
        const txt = textOf(p.item.content).split("# My request:").at(-1).trim();
        if (!txt.startsWith("<")) at.preview = clean(txt, 78);
      }
      continue;
    }
    if (rec.type === "event_msg") {
      const item = p.type === "exec_command_end" ? p : p.item;
      if (item && (item.type === "CommandExecution" || item.type === "exec_command_end")) {
        const cmd = Array.isArray(item.command) ? item.command.at(-1) : item.command;
        if (item.exit_code === 0 && (!item.status || item.status === "completed"))
          returned(ctx, candidates(cmd), item.aggregated_output || item.stdout);
      }
      continue;
    }
    if (rec.type !== "response_item") continue;
    if (p.type === "message" && p.role === "user") {
      for (const part of p.content || []) {
        const body = part.text?.trim();
        if (!body?.startsWith("<skill>")) continue;
        for (const m of body.matchAll(
          /<skill>\s*<name>([^<]+)<\/name>\s*<path>[^<]+SKILL\.md<\/path>([\s\S]*?)<\/skill>/g,
        )) {
          if (m[2].trim()) note(ctx, m[1].trim(), "注入");
        }
      }
    } else if (p.type === "custom_tool_call" || p.type === "function_call") {
      let code = p.input || "";
      if (p.type === "function_call") {
        try {
          const args = JSON.parse(p.arguments);
          code = args.cmd || args.command || "";
          if (Array.isArray(code)) code = code.at(-1);
        } catch {
          continue;
        }
      }
      const names = typeof code === "string" ? candidates(code) : [];
      if (names.length && p.call_id) pending.set(p.call_id, { ctx, names });
    } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
      const call = pending.get(p.call_id);
      if (!call) continue;
      pending.delete(p.call_id);
      const result = textOf(p.output);
      if (!/Process exited with code [1-9]|"exit_code"\s*:\s*[1-9]/.test(result))
        returned(call.ctx, call.names, result);
    }
  }
  return record;
}
const cache = new Map();
let busy;
async function refresh() {
  if (!busy)
    busy = build().finally(() => {
      busy = null;
    });
  return busy;
}
async function build() {
  const files = inventory(),
    titles = indexes(),
    records = [];
  const seen = new Set(files);
  for (const file of cache.keys())
    if (!seen.has(file)) {
      cache.delete(file);
    }
  let badLines = 0,
    badFiles = 0;
  for (const file of files) {
    try {
      const st = fs.statSync(file),
        key = st.mtimeMs + ":" + st.size;
      let record = cache.get(file);
      if (!record || record.key !== key) {
        record = await scan(file);
        record.key = key;
        cache.set(file, record);
      }
      badLines += record.errors;
      if (record.id && !record.hidden) records.push(record);
    } catch (e) {
      badFiles++;
      if (mode !== "mcp" && mode !== "panel")
        console.error("读取失败", path.basename(file), e.code || e.name);
    }
  }
  const parents = new Map(records.filter((r) => r.parent).map((r) => [r.id, r.parent]));
  function root(id) {
    const chain = new Set();
    while (parents.has(id) && !chain.has(id)) {
      chain.add(id);
      id = parents.get(id);
    }
    return id;
  }
  const sessions = new Map(),
    hits = new Map();
  // 优先使用主会话，忽略子代理携带的相同历史轮次。
  records.sort((a, b) => Number(!!a.parent) - Number(!!b.parent) || a.stamp - b.stamp);
  for (const record of records) {
    const id = root(record.id);
    if (!sessions.has(id))
      sessions.set(id, {
        id,
        title: titles.get(id) || "未命名对话",
        ms: 0,
        turns: new Map(),
        children: new Map(),
        loose: [],
      });
    const s = sessions.get(id);
    s.ms = Math.max(s.ms, record.stamp);
    for (const [k, t] of record.turns) {
      if (s.turns.has(k)) continue;
      const bag = record.parent ? s.children : s.turns;
      if (!bag.has(k)) bag.set(k, { ...t, events: [] });
    }
    for (const [k, r] of record.hits) {
      if (r.ms < since) continue;
      const key = id + "|" + k;
      if (!hits.has(key)) hits.set(key, { ...r, session: id });
    }
  }
  for (const s of sessions.values()) {
    s.ordered = [...s.turns.values()].sort((a, b) => a.ms - b.ms);
    s.ordered.forEach((t, i) => (t.n = i + 1));
  }
  const rows = [...hits.values()].sort((a, b) => b.ms - a.ms || a.skill.localeCompare(b.skill));
  for (const r of rows) {
    const s = sessions.get(r.session);
    let k = r.turn;
    const chain = new Set();
    while (!s.turns.has(k) && s.children.has(k) && !chain.has(k)) {
      chain.add(k);
      const t = s.children.get(k);
      k = t.root || t.parent;
    }
    const parent = s.turns.get(k);
    const agent = r.id !== r.session && !s.turns.has(r.turn);
    if (!agent) r.id = r.session;
    r.num = parent?.n;
    const bag = parent?.events || s.loose;
    for (const type of r.sources) bag.push({ skill: r.skill, ms: r.events[type], type, agent });
  }
  const list = [...sessions.values()]
    .sort((a, b) => b.ms - a.ms)
    .map((s) => ({ id: s.id, title: s.title, ms: s.ms, count: s.ordered.length }));
  return { files, badFiles, badLines, sessions, rows, list, root };
}
function select(data, value) {
  const prefix = lookup(value);
  if (!prefix) return null;
  const main = data.root(prefix);
  const choices = data.list.filter((x) => x.id.startsWith(main));
  return choices.length === 1 ? choices[0].id : null;
}
function project(data, id, preview = false) {
  const s = data.sessions.get(id);
  if (!s) return null;
  const byTime = (a, b) => a.ms - b.ms || a.skill.localeCompare(b.skill);
  const turns = s.ordered.map((t) => ({
    n: t.n,
    ms: t.ms,
    preview: preview ? t.preview : "",
    events: t.events.sort(byTime),
  }));
  if (s.loose.length) turns.push({ n: 0, ms: 0, events: s.loose.sort(byTime) });
  return { id, title: s.title, turns };
}
function printTurns(view, md) {
  console.log((md ? "\n## " : "\n") + "逐轮记录 · " + view.title + "\n" + view.id + "\n");
  for (const t of view.turns) {
    if (t.ms && t.ms < since && !t.events.length) continue;
    const label = t.n ? "第 " + t.n + " 轮  " + time(t.ms) : "未定位到主轮次";
    const events = t.events.map(
      (e) => time(e.ms).slice(11) + " " + (e.agent ? "子代理" : "") + e.type + " " + e.skill,
    );
    console.log((md ? "- " : "") + label + "  " + (events.join("、") || "未检出新的技能加载"));
  }
}
async function command() {
  const data = await refresh();
  const { files, badFiles, badLines } = data;
  if (!files.length) fail("没有找到会话记录，请检查 CODEX_HOME。");
  if (badFiles || badLines) {
    console.error(
      "结果可能不完整。出错文件 " + badFiles + " 份，无法解析的行 " + badLines + " 条。",
    );
    process.exitCode = 2;
  }
  if (mode === "list") {
    for (const x of data.list) console.log(time(x.ms), x.id, x.title);
    return;
  }
  const ids = data.list.map((x) => x.id);
  if (filter) {
    filter = select(data, filter);
    if (!filter) fail("未匹配到唯一主会话。请用 --list 查看标题和 ID。");
  }
  const view = filter ? project(data, filter) : null;
  const rows = filter ? data.rows.filter((r) => r.session === filter) : data.rows;
  const groups = new Map(),
    sessions = new Map();
  for (const r of rows) {
    if (!groups.has(r.skill)) groups.set(r.skill, []);
    if (!sessions.has(r.session)) sessions.set(r.session, []);
    groups.get(r.skill).push(r);
    sessions.get(r.session).push(r);
  }
  const unique = (list, key) => new Set(list.map((r) => r[key])).size;
  const summary = [...groups]
    .map(([name, list]) => [
      name,
      list.length,
      unique(list, "session"),
      list.filter((r) => r.sources.has("注入")).length,
      time(list[0].ms).slice(0, 10),
    ])
    .sort((a, b) => b[1] - a[1] || b[2] - a[2] || a[0].localeCompare(b[0]));
  const label = rows.length
    ? time(rows.at(-1).ms).slice(0, 10) + " 至 " + time(rows[0].ms).slice(0, 10)
    : "未检出符合条件的技能加载记录";
  const total =
    groups.size +
    " 个技能，涉及 " +
    sessions.size +
    " 个主会话、" +
    unique(rows, "turn") +
    " 个轮次，合计 " +
    rows.length +
    " 条技能加载记录。";
  const status = badFiles || badLines ? "有记录未能读取，请查看终端提示。" : "";
  if (mode === "csv") {
    console.log("\uFEFF本地时间,技能,证据,主会话ID,轮次ID,主对话轮次,来源");
    for (const r of rows)
      console.log(
        [
          time(r.ms),
          r.skill,
          [...r.sources].sort().join("+"),
          r.session,
          r.turn,
          String(r.num || "未定位"),
          r.id === r.session ? "主对话" : "子代理",
        ]
          .map(
            (v) =>
              '"' +
              String(v)
                .replace(/^[=+@-]/, "'$&")
                .replaceAll('"', '""') +
              '"',
          )
          .join(","),
      );
  } else if (mode === "report") {
    console.log("# Codex 技能加载统计\n");
    console.log("**" + total + "**\n");
    console.log(
      "生成于 " +
        time(Date.now()) +
        "（本地时间）。扫描了 " +
        files.length +
        " 份本机会话及归档日志。" +
        status +
        "  ",
    );
    console.log(
      (rows.length ? "检出记录的日期范围为 " : "") +
        label +
        "。" +
        (days ? "仅统计近 " + days + " 天。" : "") +
        (filter ? "已筛选主会话 " + filter + "。" : "") +
        "\n",
    );
    console.log("## 按技能汇总\n");
    console.log(
      "| 技能 | 加载轮次 | 主会话数 | 其中有正文注入的轮次 | 最近加载 |\n|---|---:|---:|---:|---|",
    );
    for (const r of summary) console.log("| " + r.join(" | ") + " |");
    console.log("\n## 如何解读\n");
    console.log(
      "- 记录包括对话中直接注入的技能正文，以及读取指定 SKILL.md 后返回了匹配名称和描述的操作。只在清单中出现、仅被提及或只搜索文件名均不计入。",
    );
    console.log(
      "- 同名技能在同一轮最多计一次。子代理归入所属主会话，其独立轮次单独计数。不同技能可出现在同一轮。",
    );
    console.log(
      "- 加载表示看过技能说明。查看、维护技能也可能计入。复用先前上下文、日志截断、不同加载方式或元数据缺失可能漏计。",
    );
    console.log("\n## 重新统计\n");
    console.log(
      "在脚本所在目录运行 `node codex-skills.mjs --days 30` 可查看近 30 天。省略 `--days 30` 可查全部历史。用 `node codex-skills.mjs --csv > 明细.csv` 导出逐轮数据。",
    );
    if (filter) printTurns(view, true);
    console.log("\n## 各主会话加载的技能\n");
    console.log(
      "按最近加载时间排列。括号内为该技能在此会话的加载轮次。可将会话前缀传给脚本的 `--session` 参数。\n",
    );
    console.log("| 最近加载 | 主会话前缀 | 技能（轮次） |\n|---|---|---|");
    for (const [id, list] of sessions) {
      const counts = new Map();
      for (const r of list) counts.set(r.skill, (counts.get(r.skill) || 0) + 1);
      const s = [...counts]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => k + "（" + v + "）")
        .join("、");
      let length = 13;
      while (
        length < id.length &&
        ids.some((other) => other !== id && other.startsWith(id.slice(0, length)))
      )
        length++;
      console.log("| " + time(list[0].ms) + " | `" + id.slice(0, length) + "` | " + s + " |");
    }
  } else {
    console.log(label + "\n" + total);
    if (rows.length) {
      console.log("技能".padEnd(32) + "轮次    主会话    正文注入    最近加载");
      for (const [skill, n, s, i, d] of summary)
        console.log(
          skill.padEnd(34) + String(n).padEnd(8) + String(s).padEnd(10) + String(i).padEnd(12) + d,
        );
    }
    if (filter) printTurns(view, false);
    console.log("按技能和轮次去重，子代理归入主会话。加载记录只能近似反映使用情况。");
  }
}
async function panelData(id, preview) {
  const data = await refresh();
  const token = id || (mode === "panel" ? filter || process.env.CODEX_THREAD_ID : "");
  const target = select(data, token);
  let warning = "";
  if (!data.files.length) warning = "未找到本机会话，请检查 CODEX_HOME。";
  else if (data.badFiles || data.badLines)
    warning =
      "有 " + data.badFiles + " 份日志或 " + data.badLines + " 行记录读取失败，统计可能不完整。";
  else if (token && !target) warning = "无法定位唯一对话，请重新选择。";
  return { list: data.list, view: project(data, target, preview), warning };
}
async function serve() {
  const secret = randomBytes(24).toString("hex");
  const server = http.createServer(async (req, res) => {
    const origin = "http://127.0.0.1:" + server.address().port;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const stop = (code) => {
      res.writeHead(code);
      res.end();
    };
    if (
      req.method !== "GET" ||
      req.headers.host !== origin.slice(7) ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return stop(403);
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === "/") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(panelHTML(false));
      }
      if (url.pathname !== "/data") return stop(404);
      if (req.headers["x-panel-key"] !== secret) return stop(403);
      lastActive = Date.now();
      const data = await panelData(
        url.searchParams.get("id"),
        url.searchParams.get("preview") === "true",
      );
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    } catch {
      stop(500);
    }
  });
  let lastActive = Date.now();
  server.listen(0, "127.0.0.1", () => {
    console.log("http://127.0.0.1:" + server.address().port + "/#" + secret);
    console.log("仅限本机。按 Ctrl+C 停止。面板无访问 60 分钟后自动结束。");
    refresh().catch(() => {});
  });
  setInterval(() => {
    if (Date.now() - lastActive > 3600000) server.close();
  }, 60000).unref();
}
const uri = "ui://skill-trace/timeline-v1-1";
const permissions = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const iconSVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#087868"/><path d="M12 22L32 13L52 22L32 31Z M12 33L32 42L52 33M12 44L32 53L52 44" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const icons = [
  {
    src: "data:image/svg+xml;base64," + Buffer.from(iconSVG).toString("base64"),
    mimeType: "image/svg+xml",
    sizes: ["64x64"],
  },
];
const mcpTools = [
  {
    name: "skill_trace",
    icons,
    title: "技能记录",
    description: "在对话旁打开本地技能读取记录。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: permissions,
    _meta: {
      ui: { resourceUri: uri, visibility: ["app"] },
      "openai/ui": { entrypoints: [{ type: "thread" }, { type: "global" }] },
    },
  },
  {
    name: "skill_trace_read",
    title: "查看技能轮次",
    description: "供面板按选择的本机对话显示轮次。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", maxLength: 100 }, preview: { type: "boolean" } },
      additionalProperties: false,
    },
    annotations: permissions,
    _meta: { ui: { visibility: ["app"] } },
  },
];
const mimeType = "text/html;profile=mcp-app";
const descriptor = { uri, mimeType, name: "skill-trace", title: "技能记录" };
const capabilities = { tools: {}, resources: {} },
  serverInfo = { name: "skill-trace", icons, version: "1.1.0" };
async function mcpRequest(method, p) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
          p.protocolVersion,
        )
          ? p.protocolVersion
          : "2025-11-25",
        serverInfo,
        capabilities,
      };
    case "server/discover":
      return {
        resultType: "complete",
        supportedVersions: ["2026-07-28", "2025-11-25"],
        capabilities,
        _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
        ttlMs: 300000,
        cacheScope: "private",
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: mcpTools };
    case "resources/list":
      return { resources: [descriptor] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "resources/read":
      if (p.uri !== uri) throw -32602;
      return {
        contents: [
          {
            uri,
            mimeType,
            text: panelHTML(true),
            _meta: {
              ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: false },
            },
          },
        ],
      };
    case "tools/call": {
      const a = p.arguments || {};
      if (p.name === "skill_trace")
        return { content: [{ type: "text", text: "请选择要查看的本机对话。" }] };
      if (
        p.name !== "skill_trace_read" ||
        (a.id !== undefined &&
          (typeof a.id !== "string" || a.id.length > 100 || (a.id && !lookup(a.id))))
      )
        throw -32602;
      const trace = await panelData(a.id, a.preview === true);
      return { content: [{ type: "text", text: "对话技能记录已更新。" }], _meta: { trace } };
    }
    default:
      throw -32601;
  }
}
async function mcp() {
  const answer = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  for await (const line of readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      answer({ id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    if (!m || !("id" in Object(m)) || !m.method) continue;
    try {
      const result = await mcpRequest(m.method, m.params || {});
      if (m.params?._meta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28") {
        result.resultType = "complete";
        result._meta = { ...result._meta, "io.modelcontextprotocol/serverInfo": serverInfo };
        if (m.method === "resources/read" || m.method.endsWith("/list"))
          Object.assign(result, { ttlMs: 60000, cacheScope: "private" });
      }
      answer({ id: m.id, result });
    } catch (e) {
      answer({
        id: m.id,
        error: {
          code: typeof e === "number" ? e : -32603,
          message:
            e === -32601
              ? "Method not found"
              : e === -32602
                ? "Invalid params"
                : "Could not read local session records",
        },
      });
    }
  }
}
if (mode === "panel") await serve();
else if (mode === "mcp") await mcp();
else await command();

function panelHTML(isMCP) {
  return fs
    .readFileSync(new URL("./panel.html", import.meta.url), "utf8")
    .replace("__IS_MCP__", String(isMCP));
}
