# pipeagent

统一任务调度：**cron / agent / 程序** 用同一个入口产任务，由 **程序** 或 **agent** 消费。

只有两个动词：

```text
produce  产一条任务（唯一写入口）
consume  认领并执行任务（唯一循环）
```

面板、审计、成本、提交、通知策略都不在核心内。任务类型决定谁来执行，生产者不需要知道。

---

## 快速开始

跨平台：同一条命令在 Windows（cmd / PowerShell）、macOS、Linux 上一致。

```powershell
cd D:\bugBot\pipeagent
npm install
npm link                # 只做一次：把 pipeagent 命令装进 PATH（等价的还有 npm i -g .）

# 1) 建一个工作区和配置
mkdir D:\pipeagent-demo
copy config.example.yaml config.yaml
# 改 config.yaml 里的 workspace: D:/pipeagent-demo

# 2) 产一条任务
pipeagent produce report

# 3) 跑一轮消费
pipeagent consume --once

# 4) 看结果
pipeagent list
pipeagent show <任务 id>
```

不装到 PATH 也能用：`node bin/pipeagent.mjs <命令>`（任何平台）。

真实使用：cron 只产任务，消费者常驻。

```
*/5 * * * *  pipeagent produce scan
0 9 * * *    pipeagent produce report
```

> 仓库里没有任何 `.cmd` / `.sh` 启动脚本。Windows 的 `.cmd`/`.ps1` 是 `npm link` 生成的 shim，
> macOS/Linux 是符号链接，都指向 `bin/pipeagent.mjs`。

---

## 命令（17 条）

| 命令 | 作用 |
|---|---|
| `produce <type>` | 生产任务；`--payload k=v`、`--dedupe`、`--run-at "+30m"`、`--priority`、`--json` |
| `run <type>` | 前台直跑（生产 + 认领 + 执行）：参数同 produce，`--run-at` 忽略；退出码反映成败，给「准点必须跑」的定时任务用 |
| `run-one --task <id>` | 认领指定任务并执行（API / worker 用） |
| `remind --at <时间> --text <内容>` | 登记一次性提醒；`--grace 120`（分钟）、`--title`、`--dedupe` |
| `consume` | 常驻消费；`--once` 跑一轮、`--type a,b`、`--group alert=2,program=1`（覆盖分组额度）、`--concurrency N`（覆盖 agent 池） |
| `ensure-consumer` | 消费者不在跑就拉起（幂等；给 cronn 每分钟守护用） |
| `serve` | HTTP API（`api.enabled=true` 才启动；默认 `127.0.0.1:8787`） |
| `ensure-serve` | API 服务不在跑就拉起（幂等；给 cronn 每分钟守护用） |
| `gateway [平台]` | IM 网关：前台常驻（默认 `opencode` 对话；`fake` 用于本地验证）；`--dir`、`--dry-run` |
| `gateway start/status/stop/restart [平台]` | 后台常驻管理；`status --json`；日志写 `<logDir>`，不新增监听端口 |
| `ensure-gateway` | 网关不在跑就拉起（幂等；给 cronn 每分钟守护用） |
| `list` | 看任务；`--status`、`--type`、`--queue`、`--json` |
| `show <id>` | 详情 + 事件流 + 下游任务 |
| `retry <id>` | 手动重跑（同键有未结束任务时会拒绝） |
| `cancel <id>` | 取消；running 先中断会话 |
| `open <id>` | 打印打开该任务会话的命令 |
| `types` | 已注册类型 |
| `doctor` | 体检：必选项 + 消费者存活 + 通知密钥/事件 + cronn 里的定时是否存在/启用；`--strict`、`--json` |
| `config` | 打印解析后的配置（含本机覆盖、cronn 对接、required） |

### IM 网关（gateway）

```bash
set WECOM_BOT_ID=xxx
set WECOM_SECRET=xxx
node bin/pipeagent.mjs gateway                    # 前台常驻；Ctrl+C 退出
node bin/pipeagent.mjs gateway --dry-run          # 只校验凭证与配置
node bin/pipeagent.mjs gateway fake               # 不连企微，终端里手动对话

node bin/pipeagent.mjs gateway start              # 后台常驻；关终端不影响收发
node bin/pipeagent.mjs gateway status             # 看 pid / 运行时长 / 日志 / 统计（--json）
node bin/pipeagent.mjs gateway stop               # 优雅停止，最多等 10 秒
node bin/pipeagent.mjs gateway restart            # stop + start
node bin/pipeagent.mjs ensure-gateway             # 不在跑就拉起（cronn 用）
```

- 默认 `gateway.handler: opencode`：一个企微会话对应一个连续 opencode 会话，目录挂在会话上；`echo` / `help` / `dir` 保留用于回退。
- 会话内命令：`/dir`、`/new <绝对路径>`（切目录并重置上下文）、`/stop`（中断当前并清空排队）、`/help`。
- 群消息在平台层剥掉「@机器人名 」前缀，handler 只看到正文；群内多人共享同一个群会话上下文。
- 与任务链路**共用同一个 opencode serve / DB**，不另起第二个 serve；gateway 会话通过 `agents.gateway` 放开权限，任务链路默认 agent 不变。
- gateway 本身不监听端口（出站 WebSocket）；后台 `stop` 不会停共享 serve。同一个 botId 只允许一个实例（锁在 `<data>/gateway-<平台>.lock`）。
- 状态：`<data>/gateway-<平台>.state.json`；停止标记：`<data>/gateway-<平台>.stop`；日志：`<logDir>/pipeagent-YYYY-MM-DD.log`。
- 退出码：`0` 正常、`2` 配置/凭证、`3` 被踢或连接不可恢复、`4` 已有实例在跑。

### HTTP API

`pipeagent serve` 提供 JSON 接口（产任务 / 查询 / 重跑取消 / 直跑 / 提醒 / 统计 / 诊断）。
token 首次启动生成到 `~/.pipeagent/api-token`，脚本用请求头 `Authorization: Bearer <token>`；
浏览器打开控制台会自动拿到 HttpOnly 会话 cookie，不用再填 token（`api.auth: auto` 默认，
`none` 表示完全不校验）。

- 接口文档（**一个接口一个文档**）：`docs/知识库/pipeagent/接口文档/`
- 机读描述：`docs/知识库/pipeagent/接口文档/openapi.yaml`
- 控制台：`http://127.0.0.1:8787/ui/`（同源静态页，默认进「对话」页；源码在 `ui/`；方案见 `docs/知识库/pipeagent/前端方案.md`）
- 对话：控制台内嵌 **opencode 官方 Web UI**，经 `GET /chat/open` 换一次性 token 后由 loopback 反代
  （`api.uiPort`，默认 `port+1`）托管；`GET/POST /chat/sessions…` 是给脚本用的会话 API（见 `对话.md`）

### MCP（给 agent 用）

`pipeagent mcp` 起一个 MCP stdio 服务，把三个工具给任意 opencode 会话：

| 工具 | 作用 |
|---|---|
| `sessions_list` | 列最近的会话（id / 状态 / 目录 / 标题） |
| `session_answer` | 读某个会话最近 N 条 assistant 回答（只读） |
| `session_prompt` | 往某个会话写一条 prompt（默认 `queue`，不等回答） |

接入方式：在项目的 `opencode.json` 里登记 local server，例如

```jsonc
{
  "mcp": {
    "servers": {
      "pipeagent": {
        "type": "local",
        "command": ["node", "D:/bugBot/pipeagent/bin/pipeagent.mjs", "mcp",
                    "--config", "D:/bugBot/pipeagent/config.yaml"],
        "protocol": "legacy",
        "codemode": false
      }
    }
  }
}
```

方案与验证：`docs/知识库/pipeagent/迭代/2026-12-跨会话对话/`。

---

## 配置

见 [config.example.yaml](config.example.yaml)。只有 `workspace` 和 `data` 必填。

新增一种任务 = 加一段 `types`：

```yaml
types:
  analyze:
    executor: agent          # program | agent
    prompt: ./prompts/analyze.md
    model: deepseek/deepseek-flash
    timeoutSeconds: 1800
    maxAttempts: 2
    dedupe: "analyze:{id}:{fingerprint}"
    dedupeScope: ever        # active（默认）= 未结束才占键；ever = 已完成也占键
```

- `program`：入口文件默认导出函数，入参是 `payload`，可以调用 `produce` 产出下游任务。
- `agent`：一条任务一个 opencode 会话，提示词模板支持 `{{task_id}}` `{{payload_json}}` 和 payload 任意字段。
- `dedupe`：`{payload 字段}`、`{date}`、`{bucket5m}`。
- `dedupeScope: ever`：同样的输入分析过一次就不再产任务（靠指纹区分「同一条缺陷改了」和「没变」）；成功与 failed/cancelled 终态都占键。
- `artifacts.require / watch`：必须产出哪些文件、只扫哪些目录（路径支持 payload 字段模板）；缺产物判失败并重试。
- `followUps: [commit]`：成功后自动产下游任务（N10 的提交链路）。
- `requireArtifacts: true` 是旧写法（工作区任一变化即算产物），已废弃。

### TAPD 巡检（sources / firstRun）

`jobs/scan.mjs` 是内置的 TAPD 巡检：按 `sources` 拉缺陷，按内容指纹产 `analyze` 任务。

```yaml
sources:
  - id: mine
    workspaces: auto               # auto = 我参与的全部工作区；也可写 [33124411]
    filter: { current_owner: 某某 } # 原样透传给 TAPD
    mode: full                     # full = 每轮全量；delta = 按最后修改增量
firstRun:
  mode: all                        # all = 现有全部；since = 最近 N 天；none = 只建基线
  sinceDays: 7
```

- token：`TAPD_ACCESS_TOKEN` 或 `~/.tapd.json` 的 `access_token`。
- 指纹 = id + 工作区 + 标题 + 状态 + 处理人 + 最后修改；任一变化就是新指纹 → 新任务。
- `skipStatus`：取数后按状态码过滤，默认 `["closed"]`（TAPD 的负向过滤会被静默忽略，所以必须客户端做）。想分析已关闭缺陷就写 `[]`。
- 水位（`watermark:<source>`）与首跑标记存在数据库 `meta` 里。

### 读代码（gread）

`tools/gread.mjs` 是模型读代码的唯一入口：直接 `git cat-file/grep/ls-tree` 读 bare mirror，
输出统一是 `repo@sha:文件:行`，引用可以直接抄进文档。

```yaml
code:
  mirrors: "%LOCALAPPDATA%/tapd-bug-bot/mirrors"   # 只读镜像目录
  repos: ./repos.json                              # 仓清单（name + branches）
```

- 启动 serve 时自动注入 `PIPEAGENT_DATA/MIRRORS/REPOS` 并把 `tools/` 加到 PATH，模型直接 `gread ...` 即可。
- `jobs/mirror-sync.mjs`（cronn 每 30 分钟产一条）负责 `git fetch --prune`，保证镜像不太旧。
- 不冻结 pin：gread 解析 mirror 当前 ref；同一次读取里的 sha 仍是固定的，证据锚点照样成立。
- 自检：`pipeagent produce gread-check`，一条 120 秒的会话，返回 `gread --sha` 的输出。



### 本机专属配置（config.local.yaml）

公共配置入库，机器差异只写在同目录的 `config.local.yaml`（已 gitignore），按 key 深合并：

```yaml
# 只写和公共配置不同的字段
engine:
  concurrency: 8                 # = pools.agent（agent 池额度）
  pools:
    program: 2                   # 本机把 program 池从缺省 1 调到 2
  maxTotalConcurrency: 6         # 所有池合计上限
types:
  analyze:
    model: deepseek/deepseek-chat
  nightly-audit:            # 本机额外注册的类型
    executor: program
    entry: ./jobs/audit.mjs
```

也可以用 `--local <file>` 或 `PIPEAGENT_LOCAL` 指定别处的覆盖文件。

### 与 cronn 对接（调度层）

**「什么时候跑」交给 cronn，「跑什么」留在 pipeagent**，两份配置通过任务类型名连接。

本机文件就在项目里：`crontab.yml`（已 gitignore，每台机器一份）；模板是 [`crontab.example.yml`](crontab.example.yml)。
cronn 用 `CRONN_CONFIG` 指向它，保存后约 10 秒热加载：

```powershell
setx CRONN_CONFIG "D:\bugBot\pipeagent\crontab.yml"
```

```yaml
# crontab.yml 里最关键的两条（模板已给）
jobs:
  - name: "pipeagent 巡检"          # 必须①：产出任务
    spec: "*/5 * * * *"
    command: 'cd "D:/bugBot/pipeagent" && pipeagent produce scan'

  - name: "pipeagent 消费守护"      # 必须②：cronn 没有 @reboot，用幂等检查拉起常驻消费者
    spec: "@every 1m"
    command: 'cd "D:/bugBot/pipeagent" && pipeagent ensure-consumer'
```

对应 pipeagent 侧：

```yaml
# config.yaml
cronn:
  config: ./crontab.yml          # 本机 cronn 的任务定义
  api: http://127.0.0.1:18080    # 用来确认 job 是否启用（可选）
required:                        # doctor 校验
  - consume                      # 消费者心跳
  - produce scan                 # cronn 里有这条定时且启用
```

热更新分层（都不需要重启）：

| 改什么 | 谁感知 | 生效 |
|---|---|---|
| crontab.yml 的 spec / 增删 job | cronn | ~10 秒 |
| config.yaml / config.local.yaml 的 types、engine | pipeagent consume | 下一轮（pollSeconds） |
| 提示词模板、jobs/*.mjs | pipeagent | 下一次执行 |
| config.yaml 的 runtime.* | —— | 需重启 consume |

`pipeagent doctor` 一次性核对：配置文件、目录、类型入口文件、消费者心跳、以及 `required` 里的每条定时在 cronn 中是否存在且启用。

---

## 五条不变量

1. **同一任务不会被跑两次**：一条更新完成「选行 + 置 running + 起租约」，跨进程只有一个能拿到；崩溃后租约过期自动回收。
2. **同一幂等键不会堆两条任务**：`(type, dedupe_key)` 在未结束任务上唯一；`dedupeScope: ever` 时成功与所有终态（failed / cancelled）都占键。
3. **租约 > 超时 + 余量**：租约由配置派生，不单独开放。
4. **终态不可复生**：失败到上限、人工取消之后，巡检不会再产同键新任务；要重跑只能显式 `retry`（人工决定不被定时任务覆盖）。
5. **产物按目录校验**：`artifacts.require/watch` 决定「哪些文件算这次任务的产物」，只扫 watch 根、只认本次新建/更新的文件；工作区别处的变化不算。

---

## 成本、通知与提交

- **成本**：每次执行（含重试、限流、崩溃）在 `task_runs` 落一行，记美元原值、当时汇率、人民币快照、输入/输出/推理 token、模型、根因；`show <id>` 能看逐次记录。
- **通知**：`notify-drain` 定时扫「完成 / 失败但未通知」的任务，按 `events → policy → channels` 发送并写 `notifications`；先失败再终态各推一次，`sameBugPerDay` 控制同缺陷当天频率。密钥沿用 `%LOCALAPPDATA%/tapd-bug-bot/notify.json`，配置只写路径。`notify.events` 支持配置里新增的事件键（默认表铺底后合并，不会静默丢弃）；`remind` 在登记阶段就校验可达性，发不出去直接报错。
  - 完成通知里缺陷号是 TAPD 链接：`[缺陷 <id> · <标题前 28 字>](payload.url)`，点开就是浏览器里的缺陷页。
  - 「文档：」也是链接：`[相对路径](http://127.0.0.1:8787/doc?p=<编码后的相对路径>)`。API 的 `/doc` 把 markdown 渲染成网页（表格 / 代码 / 链接都正常），**只允许本机回环访问、只读 workspace 内、后缀白名单**；`notify.docLink.mode` 可选 `api`（默认）/ `vscode` / `both` / `off`——`vscode://` 在企微会被拦，只留作本地排障用。
  - 本机链接在手机上打不开，所以提供了**可选的文档附件**（`notify.docFile.enabled`，**默认关**，需要时显式打开）：`format` 可选 `pdf`（本机 Edge/Chrome headless 打印，手机端可直接预览）/ `md`（原样，体积小）/ `html`（渲染好的网页，能否在手机打开看客户端）。附件落在 `<data>/attachments/`，走企微 `upload_media + msgtype=file`；失败只记一行日志，不影响主通知。
  - 「根因：」那句由 `src/rootcause.ts` 三级取：① 会话回复里的 `根因：…`；② 回读产物《原因分析文档.md》的 `## 根因` / `## 结论`；③ 超过 `rootCause.summarize.maxChars` 才调一次 chat/completions 压成一句（默认 `qwen-flash`，key 优先读 `%LOCALAPPDATA%/tapd-bug-bot/llm.json` 的 `{"key":"..."}`，否则读环境变量 `DASHSCOPE_API_KEY`）。压缩失败只记日志、保留原文，不影响送达；`enabled=false` 则完全不发请求。
- **提交**：分析成功后 `followUps` 产一条 `commit` 任务，只提交该任务 `commitPaths` 内的产物；幂等（消息带 analyze 任务 id）、`serialTypes` 保证串行、只 commit 不 push；`commit-reconcile` 每 30 分钟补孤儿，首跑只建基线不回溯。

---

## 目录

```
bin/pipeagent.mjs        跨平台入口（npm bin；Windows 的 shim 由 npm 生成）
src/
  cli.ts              命令入口
  config.ts           配置分层与校验
  store.ts            SQLite：tasks / task_events / task_runs / notifications / meta，认领与租约
  consumer.ts         消费循环（并发、心跳、回收、优雅退出、followUps、串行类型）
  exec.ts             执行器契约
  executors/
    program.ts        程序执行器（加载入口文件 + 超时）
    agent.ts          agent 执行器（一条任务一个会话）
  artifacts.ts        产物按目录校验（逐根快照 + require 判定）
  fx.ts               美元→人民币汇率（缓存 + 兜底）
  adapters/tapd.ts    TAPD 只读取数 + 内容指纹
  runtime/opencode.ts opencode 运行时（serve 复用 + 稳定收尾）
  gateway/            IM 网关（共享同一个 opencode serve）
    index.ts          起平台 → 分发消息 → 会话/处理器 → 进度 → 优雅退出（按 botId 单实例）
    platform.ts       Platform 契约 + 注册表
    session.ts        会话表（chatId → 目录）与 /dir /new /help /stop
    runs.ts           单会话运行队列（串行、排队、/stop 清队列）
    handler.ts        消息处理契约 + 内置 echo / help / dir / boom
    handlers/opencode.ts  opencode 对话 handler（会话绑定、等待、进度、错误归一）
    bindings.ts       chatKey → opencode sessionId 映射（落 <data>/gateway-opencode-sessions.json）
    lifecycle.ts      后台 start / stop / status / restart / ensure（state/stop 文件）
    config.ts         gateway 段解析、默认值、凭证与脱敏
    lock.ts           按 botId 的单实例锁
    text.ts           字节截断 / 预览 / 时间格式
    platforms/wecom/  conn（官方 SDK 适配）/ reply（流式与窗口回退）/ quota（24+6 限流）
    platforms/fake/   测试用假平台（也是 `gateway fake` 的实现）
  prompt.ts           模板与幂等键渲染
  workspace.ts        目录快照
  doctor.ts           体检（必选项 / 消费者 / cronn / 通知密钥）
  log.ts              日志
tools/gread.mjs       模型读代码的唯一入口（只读 mirror，repo@sha:file:line）
jobs/                 内置任务：scan / mirror-sync / daily-report / notify-drain / commit / commit-reconcile
jobs/lib/             通知三层（notify/）与本机用量（usage.mjs）
ui/                   控制台静态页（index.html / style.css / app.js；由 src/api/server.ts 托管）
scripts/              一次性迁移（migrate-fingerprint.mjs）
prompts/              提示词模板
test/                 node:test
```

---

## 测试

```powershell
npm run typecheck
npm test
```

覆盖：认领互斥与串行排除、幂等（含终态占键）、租约回收、重试间隔、取消、产物按目录校验、task_runs 成本、通知状态机与去重、提交白名单/幂等/复核、端到端（program 执行器 + followUps）；gateway 的会话目录隔离、命令拦截、假平台端到端、字节截断、按会话限流、流窗口回退、单实例锁。
