# herdr-swarm

在 **Herdr**（`herdr-core` / `hc` + `herdr-app`）中编排多 Agent **Claude Code** 蜂群的 skill、看板 mod 与角色模板。成员通过共享追加式消息板协作，用 `@mention` 互相唤醒，用 git worktree 隔离并行作者，并由只读 verifier 与停滞 monitor 守住质量与进度。

## 核心能力

- **角色隔离**：6 个 Herdr 模板（coordinator / worker / verifier / helper / monitor / narrator），其中 `swarm-monitor` 固定使用 `command: pi`，`swarm-verifier` 使用 `command: codex --no-daemon`，其余角色以 `command: claude` 启动。
- **确定性协作引擎**：`scripts/swarmctl.py` 维护原子化 `board.jsonl`、`members.json`、`channels.json`、`plan.json` / `view.json`，负责 `@mention` 门铃、频道隔离、worktree 生命周期与 5 类停滞诊断。
- **原生可视化**：`swarm-board` mod 提供 Board / Members / Graph / Overview 四个面板。

## 核心组件

### 1. Skill

Skill 入口为 [SKILL.md](SKILL.md)，当用户提出「蜂群」「herdr-swarm」「多 Agent 并行协作」，或复杂任务可以拆成并行独立工作流时触发。

| 文件 | 作用 |
| --- | --- |
| `SKILL.md` | Skill 入口：触发条件、Coordinator 工作流、强制人工授权门 |
| `references/protocol.md` | 寻址与提及规则（`@name` / `@prefix` / `@all` / `@#channel`）、频道可见性、状态机、故障恢复、worktree 落地 |
| `references/overview-and-narrator.md` | `pane` / `narrator` 两种 Overview 模式与 `plan.json` / `view.json` schema |
| `references/monitor-stall-rules.md` | 5 类停滞根因、告警限流、休眠与恢复规则 |

### 2. Mod

`assets/mods/swarm-board/` 是 Herdr App 原生 mod，包含 `mod.json`、`main.js` 与 SVG 图标：

| 面板 | 内容 |
| --- | --- |
| **Board** | 消息流、搜索、过滤、follow、`#seq` 引用、频道切换 |
| **Members** | Coordinator / Active / Standing by / Retired 分组，叠加实时 OSC 7501 状态，一键 Peek / Focus |
| **Graph** | 带权重的 `@mention` 关系图与时间线回放 |
| **Overview** | 存在 `plan.json` 或 `view.json` 时渲染目标、任务与线程进度 |

安装后可通过 Herdr 工具栏的 `Swarm` 按钮，或 Command Palette → `Open Swarm Board` 打开。Coordinator 默认不自动弹面板。

### 3. 角色模板

`assets/templates/` 下的模板由 `scripts/install.sh` 复制到 `~/.config/herdr-core/templates/`，由 `swarmctl add` 按角色拉起。

| 模板 | 角色 | 命令 | 职责 | 建议工作区 |
| --- | --- | --- | --- | --- |
| `swarm-coordinator.md` | Coordinator | `claude` | 拆解任务、路由、判断结果、向用户汇报；不在主线写代码 | `inherit` |
| `swarm-worker.md` | Worker / Author | `claude` | 在指定 scope 内实现并提交到 `swarm/<id>/<member>` 分支 | `worktree` |
| `swarm-verifier.md` | Verifier | `codex --no-daemon` | 只读审查 diff、运行测试；缺陷直接回报作者，不代改代码 | `inherit` |
| `swarm-helper.md` | Helper | `claude` | 承担父 worker 的子任务，只向 `@<ADDED_BY>` 汇报 | 由父任务决定 |
| `swarm-monitor.md` | Monitor | `pi` | 每 3 分钟 tick，仅在确认全局停滞后发一条可操作告警 | `inherit` |
| `swarm-narrator.md` | Narrator | `claude` | 只读，维护 `view.json` / `prefs.md` / 可选 `view.html`，从不发帖 | `inherit` |

## 前置要求

- Herdr 的 `herdr-core`（提供 `hc` 命令）与 `herdr-app`
- Claude Code CLI（`claude`）、Pi Agent CLI（`pi`，用于 Monitor）与 Codex CLI（`codex`，用于 Verifier）在 `PATH` 中
- Python 3.8+
- git（并行作者使用 worktree 隔离）

## 安装

```sh
git clone <repo-url> ~/herdr-swarm
cd ~/herdr-swarm
./scripts/install.sh
```

`install.sh` 是幂等的，会做三件事：

1. 将本仓库软链到 `~/.claude/skills/herdr-swarm` 与 `~/.gemini/config/skills/herdr-swarm`。
2. 复制 `assets/templates/swarm-*.md` 到 `~/.config/herdr-core/templates/`。
3. 复制 `assets/mods/swarm-board/` 到 `~/.config/herdr-app/mods/swarm-board/`。

验证：

```sh
hc templates --json          # 6 个 swarm-* 模板均无 error
herdr-app check ~/.config/herdr-app/mods/swarm-board
```

## 快速开始

以下命令以 Coordinator 身份执行：

```sh
export SWARMCTL="python3 /path/to/herdr-swarm/scripts/swarmctl.py"

# 1. 初始化 swarm（默认 pane 模式，由 plan.json 驱动 Overview）
$SWARMCTL init --title "Fix parser and API" --repo /path/to/repo --overview-mode pane

# 2. 记录返回的 swarm_dir，供后续命令使用
export SWARM_DIR="$HOME/.local/share/herdr-swarm/<swarm-id>"

# 3. 拉起成员：并行作者用 worktree，只读角色用 inherit
$SWARMCTL add --dir "$SWARM_DIR" --name parser --role worker --workspace worktree \
  --brief "You own src/parser/. Fix failing cases, commit on your branch, then post '@verifier please verify #seq'."

$SWARMCTL add --dir "$SWARM_DIR" --name verifier --role verifier --workspace inherit \
  --brief "Read-only verifier for parser. Inspect worktree diffs, run the suite, report defects to the author."

$SWARMCTL add --dir "$SWARM_DIR" --name monitor --role monitor --workspace inherit \
  --brief "Stall monitor. Start the 3-minute ticker; post only to break a confirmed global stall."

# 4. 发布 Overview 计划
$SWARMCTL plan-set --dir "$SWARM_DIR" --json '{
  "goal": {"title": "Fix parser and API", "line": "Implement fixes in worktrees, then verify."},
  "tasks": {"parser": "Fix parser cases", "verifier": "Verify worktree diffs"},
  "threads": [{"id": "t-parser", "title": "Parser fixes", "goal": "All parser tests pass.", "tasks": ["parser", "verifier"]}]
}'

# 5. 协调循环
$SWARMCTL status --dir "$SWARM_DIR" --json
$SWARMCTL read   --dir "$SWARM_DIR" --as coordinator --since <LAST>
$SWARMCTL post   --dir "$SWARM_DIR" --as coordinator "@verifier check #4"

# 6. 收尾：验证通过、人工授权合并后，发无 @mention 的 [done] 摘要
$SWARMCTL post --dir "$SWARM_DIR" --as coordinator --channel main "[done] Parser fixes verified (#14)."
$SWARMCTL monitor-stop --dir "$SWARM_DIR"
```

> 合并主干、推送远端、生产变更、不可逆数据库/IaC 操作、密钥/IAM 变更等动作，必须先取得用户显式授权。详见 `SKILL.md` 的强制授权门。

## 命令速查

| 命令 | 说明 |
| --- | --- |
| `init` | 创建 swarm 目录与 `meta.json` / `members.json` / `channels.json` / `board.jsonl` |
| `title` | 重命名 swarm |
| `channel create\|list\|subscribe\|unsubscribe\|archive` | 管理频道 |
| `add` | 按角色模板拉起成员，支持 `--count` / `--task` 分片、`--dry-run` |
| `post` / `read` | 发帖并唤醒被 `@` 的成员 / 按 `#seq` 读取可见消息 |
| `status` | 花名册叠加实时 `hc` 状态 |
| `wait` | 阻塞等待匹配的 board 消息（替代 sleep 轮询） |
| `kill` | 终止成员并清理 worktree，支持 `--keep-worktree` / `--cascade` |
| `plan-set` / `view-set` | 校验并原子写入 `plan.json` / `view.json` |
| `diagnose` | 5 类停滞诊断与休眠检查 |
| `monitor-start` / `monitor-stop` | 启动 / 停止 Monitor 的 3 分钟 ticker |
| `board-open` | 以 `tab` / `split` / `overlay` 打开看板 |
| `watch` | 终端内实时查看 board |

## 目录结构

```text
herdr-swarm/
├── SKILL.md
├── README.md
├── .gitignore
├── assets/
│   ├── mods/swarm-board/   # mod.json、main.js、icons/
│   └── templates/          # 6 个 swarm-* 角色模板
├── references/             # protocol / overview / monitor 规则
└── scripts/
    ├── install.sh
    ├── swarmctl.py         # 零依赖协作引擎
    └── test_swarmctl.py    # 端到端测试
```

运行期数据不在仓库内：board 状态位于 `$HERDR_SWARM_HOME` 或 `~/.local/share/herdr-swarm/<swarm-id>/`，worktree 位于 `~/.herdr/worktrees/<repo>/`。

## 测试

```sh
python3 scripts/test_swarmctl.py
```

测试使用 fake `hc` shim 与临时 git 仓库，覆盖 worktree、board 加锁、频道隔离、`@mention` 唤醒、blocked 终端保护、narrator 限制、`plan` / `view` 校验、停滞诊断与限流、休眠/恢复。不会启动真实 Herdr 窗口，也不会修改用户配置。

## 仓库边界

本仓库只跟踪核心运行文件：skill、references、`swarmctl.py`、安装脚本、mod 与角色模板。`evals/` 是本地评测资产，已写入 `.gitignore`，保留在工作区但不进入版本库；`__pycache__/`、`.venv/`、`.DS_Store` 等本地产物同样忽略。
