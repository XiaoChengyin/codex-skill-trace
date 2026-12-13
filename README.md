# Codex Skill Trace · 技能记录

在 Codex 对话旁查看每一轮加载了哪些技能。选中一个技能，就能找到它在哪一轮被读取、当时问了什么，以及是否由子代理读取。

**示例**（模拟数据）

| 轮次 | 提问摘录 | 加载记录 |
| --- | --- | --- |
| 第 1 轮 | 查一下这份文档的最新用法 | 09:14 读取 `openai-docs` |
| 第 2 轮 | 把刚才的结果整理成清单 | 未检出新的技能加载 |
| 第 3 轮 | 生成 PDF，并检查排版 | 09:19 注入 `pdf`，09:20 子代理读取 `pdf` |

## 在 Codex 桌面端使用

需要支持本地插件和 MCP Apps 的桌面客户端、带有 `codex plugin` 命令的 Codex CLI，以及可从 PATH 启动的 Node.js 24 或更新版本。无需安装 npm 依赖。

```sh
codex plugin marketplace add XiaoChengyin/codex-skill-trace
codex plugin add skill-trace@local-skill-tools
```

1. 保存手头工作，完全退出桌面应用并重新打开。首次安装前已打开的对话可能仍使用旧的服务列表。
2. 从左侧栏打开 **技能记录**，或在对话右侧的 **显示标签页** 菜单中选择它。入口位置取决于客户端版本和工作区设置。
3. 点击面板顶部的标题，按对话标题搜索，或粘贴完整的 `codex://threads/…` 链接。macOS 可用 ⌘⌥L 复制当前对话链接。
4. 点击技能名或选择“有文件读取”筛选轮次。**显示提问** 默认勾选，展示每轮首条提问的简短摘录。用右上角刷新按钮获取新记录。

每个面板跟踪其选中的对话。切换左侧对话后，请核对面板顶部的标题。

## 直接在本机运行

只体验面板或导出统计时，可以跳过插件安装。

```sh
git clone https://github.com/XiaoChengyin/codex-skill-trace.git
cd codex-skill-trace/plugins/skill-trace
node codex-skills.mjs --panel
```

打开终端打印的地址。面板只监听 `127.0.0.1`，每 5 秒更新可见页面，连续 60 分钟未收到数据请求会自动退出。按 Ctrl+C 可停止。地址包含临时访问凭据，请勿分享。

在同一目录下也可运行以下命令。

```sh
# 根据标题找到会话 ID
node codex-skills.mjs --list

# 支持唯一 ID 前缀，也接受完整对话链接
node codex-skills.mjs --session '替换为会话 ID 或链接'

# 在 Codex 提供 CODEX_THREAD_ID 的命令环境中使用
node codex-skills.mjs --current

# 最近 30 个自然日的汇总，以及全部历史的逐轮明细
node codex-skills.mjs --days 30 --report > report.md
node codex-skills.mjs --csv > details.csv
```

## 记录如何解读

- **读取**要求日志中有读取具体 `SKILL.md` 的操作，返回内容含匹配的技能名称与描述。仅出现在技能清单、搜索结果或对话中的名字不计入。
- **注入**表示对话中出现了包含技能正文的结构化记录。同一技能在同一执行轮次内只计一次，界面可分别展示两种方式的首次出现时间。
- 主对话按执行轮次编号，包含中断后恢复的执行。子代理有明确关联时归入对应轮次，旧日志缺少关联时单列“未定位到主轮次”。
- 加载记录只能近似反映使用情况。查阅或维护技能文件也可能留下记录。复用上文、截断日志、远程执行或日志格式变化都可能导致漏计。

## 数据与隐私

程序读取 `CODEX_HOME`（默认 `~/.codex`）下的 `session_index.jsonl`、`sessions/` 和 `archived_sessions/`，支持普通 JSONL 和 Zstandard 压缩日志。程序不执行日志里的命令，不修改会话文件，也不主动发送外网请求。插件通过本地标准输入输出向桌面客户端提供数据。

标题、提问摘录和技能名可能包含敏感内容。共享屏幕前可取消勾选“显示提问”。导出的 CSV 含会话 ID 和轮次 ID，请在分享前检查。

## 排查与卸载

- **未能显示技能记录**：如果刚安装插件，先从全局入口或新对话中打开。原对话仍报错时，完全退出并重启应用，重新进入原对话。仅关闭右侧标签页可能无法刷新已加载的服务。
- **找不到入口**：用 `codex plugin list --marketplace local-skill-tools --json` 检查安装状态，确认桌面端可以运行 `node`。也可改用上面的本机面板。
- **缺少历史**：检查 `CODEX_HOME` 是否指向实际存放日志的目录，确认 Node.js 支持 Zstandard 解压。

卸载插件并移除本仓库的插件来源：

```sh
codex plugin remove skill-trace@local-skill-tools
codex plugin marketplace remove local-skill-tools
```

## 开发

在仓库根目录执行 `node --test`。测试只使用临时目录中的模拟数据，覆盖逐轮去重、子代理归属、压缩归档、命令行查询和 MCP 面板接口。

参考 [OpenAI 插件入口](https://developers.openai.com/plugins/build/extensions)、[插件打包与安装](https://developers.openai.com/plugins/build/plugins) 和 [Codex 桌面快捷键](https://learn.chatgpt.com/docs/app/commands)。
