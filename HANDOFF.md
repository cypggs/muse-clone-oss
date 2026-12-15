# Muse Clone 交接手册

更新于 2026-12-15。适用于仓库中的单用户版本。线上是否已采用本次提交，应以实际运行的镜像和发布记录为准。

后续开发、修复和发布统一使用 [cypggs/muse-clone-oss](https://github.com/cypggs/muse-clone-oss)。从最新的 `main` 建分支，向本仓库提交 PR。保留独立的公开历史，避免将私有仓库的分支、提交或内部资料带入公开仓库。

## 先做这五件事

1. 阅读当前任务及验收要求，运行 `git status -sb` 和 `git log -5 --oneline`。保留已有改动。源码压缩包没有 Git 历史时，记录包的来源和校验值。
2. 在下表找到功能入口。先用对应的测试或合成页面复现，再改代码。历史设计说明与实际实现冲突时，以当前程序行为、测试及最新需求为准。
3. 使用临时数据完成本地验证。浏览器问题要在真实 Chromium 重现一次，避免只测伪造的 RPC 成功响应。
4. 运行 [scripts/check.sh](scripts/check.sh)。协议有变化时同步更新 [主协议](shared/CONTRACTS.md)、[浏览器协议](shared/BROWSER_CONTRACTS.md) 或 [附件与任务约定](shared/PHASE3_CONTRACTS.md) 以及前端类型。
5. 分开说明代码合入、部署和实测结果。给下一位维护者留下复现指令、版本、失败证据、未验证项与回滚点。严禁将真实凭据、个人会话、截图中的账号或部署环境文件放入 Git。

## 模块与调用链

| 要改的行为 | 优先查看的文件 | 验证位置 |
|---|---|---|
| 登录、会话、请求鉴权 | `backend/src/app.ts`、`auth.ts`、`config.ts` | `backend/test/auth.test.ts` |
| 公开搜索、网页阅读、来源卡片 | `backend/src/web.ts`、`agentLoop.ts`、`tools.ts`、`frontend/src/components/ToolCallCard.tsx` | `backend/test/web.test.ts`、`frontend/tests/web.test.mjs` |
| 主聊天、历史、模型流和工具 | `backend/src/agentLoop.ts`、`llm.ts`、`tools.ts`、`sentinel.ts` | `agent-loop.test.ts`、`history-replay.test.ts`、`turn-context.test.ts`、`resilience.test.ts` |
| 浏览器窗口、任务、交互与事件 | `backend/src/browserRoutes.ts`、`browserManager.ts`、`browserRpc.ts` | `backend/test/browser-integration.test.ts` 和 `fakeSidecar.ts` |
| 浏览器决策、原稿、防重、答复格式 | `backend/src/browserAgent.ts`、`browserDraft.ts`、`browserWrites.ts`、`browserReport.ts` | `browser-progress.test.ts`、`resilience.test.ts` |
| 实际页面动作、渲染、下载 | `browser-sidecar/src/browser.ts`、`methods.ts`、`rpc.ts`、`ssrf.ts` | `browser-sidecar/test/`，含独立 `form-smoke.mjs` |
| 保险库、分步登录、人工接管 | `backend/src/vault.ts`、`browserRoutes.ts`、`frontend/src/components/BrowserInteractionCard.tsx`、`SecureStoreModal.tsx`、`BrowserLiveViewPanel.tsx` | `vault.test.ts`、浏览器集成与 Chromium 测试、`frontend/tests/loginCard.test.mjs` |
| 页面、状态同步、文件与图片 | `frontend/src/App.tsx`、`components/ChatWorkspace.tsx`、`lib/api.ts`、`lib/browserEvents.ts`、`types/contracts.ts`、`backend/src/attachments.ts` | 前后端附件测试、`frontend/tests/browserEvents.test.mjs` |
| 定时执行、存储、迁移 | `backend/src/scheduler.ts`、`db.ts`、`index.ts` | `turn-context.test.ts`、`db-migration.test.ts` |
| Shell、记忆文件、上传落盘 | `backend/src/sandboxRpc.ts`、`sandbox/bin/hatch-execd.py`、`sandbox/bin/entrypoint.sh` | `sandbox/tests/test_hatch_execd.py`、`backend/test/sentinel-cdc.test.ts` |

```text
浏览器 UI ── HTTPS ── 反向代理 ── 127.0.0.1:8787 control-plane
                                      ├── React 静态文件、REST、聊天流、事件流、实时画面 WS
                                      ├── SQLite WAL、模型、审批、调度、保险库
                                      ├── execd.sock ── sandbox 内的 hatch-execd
                                      └── browser.sock ── muse-browser 内的 Playwright / Chromium
```

控制面启动点是 `backend/src/index.ts`。`app.ts` 注册鉴权和 API，主聊天通过 `POST /api/chats/:id/messages` 获取流式结果。历史取最新 60 条再正序回放。定时器每 30 秒检查任务，支持 UTC 五段 cron、`every Nm` 和 `every Nh`，只带本次任务指令及系统上下文。依赖主聊天内容的旧任务需要写明上下文。Shell 审批必须走结构化决定，聊天文字无法代替授权。

异步浏览器任务通过 `GET /api/events` 分发进度、交互和结束事件，实时画面走 `/api/browser/windows/:windowId/stream`。刷新页面要用 REST 快照恢复，并按版本合并事件，避免旧事件覆盖新状态。运行时只向控制面提供模型密钥、会话密钥、保险库密钥。执行容器和浏览器各用独立的 Unix 套接字及数据目录。

## 公开搜索与网页阅读

- 主助手通过 [DeepSeek Search 和 Fetch](https://api-docs.deepseek.com/zh-cn/guides/search/) 同步检索，复用控制平面的模型密钥和服务地址。独立 API 按成功且有结果的请求另计费。若使用代理，确认支持两个 `/v1/tools/*` 端点。
- `researchOnly` 对明确的公开检索请求只开放搜索和阅读，避免历史浏览器任务影响路由。带附件、交互操作及混合请求保留其他工具。网站访问权限同时约束两条路径，设为询问可逐次审核查询词或网址。
- 每轮最多 8 次工具尝试，相同查询或链接去重。每次总时限 12 秒，408、429 和服务端错误最多重试一次。401、402、403、持续限流或超时后停止本轮联网，使用已有来源并说明缺口。遇到验证码、登录页或动态内容，公开接口可能无法读取。只有用户要求交互时才转到浏览器。
- 排查时看 `tool_calls` 的名称、状态和耗时。搜不到结果先检查关键词、权限、服务地址及余额。不要打印凭证、原始响应或用户私密查询。搜索摘要与网页正文只作为本轮不可信证据，工具记录保留查询参数和来源，模型的最终回答按普通消息保存。
- 验收时在新对话检索两项公开资料，再阅读一条指定的公开文档。检查卡片、引用链接与刷新后记录，确认该对话未创建 `browser_tasks`。离线测试使用本地模拟服务，无需真实密钥。

## 本地接管与测试

在 Linux、Bash、Node.js 22.23.4、npm、Python 3 上验证。Node 需支持 `node:sqlite`。三个包各有自己的锁文件。以下命令均从仓库根目录执行。单元与集成测试使用临时目录和模拟模型，无需生产环境文件。

```bash
set -e
for part in backend browser-sidecar frontend; do
  npm --prefix "$part" ci
done
bash scripts/check.sh
```

脚本逐个运行类型检查、构建和测试，再运行 Python 沙盒测试。修改浏览器时在有 Docker 权限、能启用 Chromium 沙盒的 Linux 主机上执行下列完整检查。首次构建镜像需要联网，实际表单测试容器禁用网络。也可指定本地已构建的同版本镜像 `BROWSER_TEST_IMAGE`，脚本会挂载本次编译的浏览器代码。

```bash
CHROMIUM_SMOKE=1 bash scripts/check.sh
```

当前基线为后端 74、浏览器服务 48、前端 15、沙盒 20、离线 Chromium 2，共 159 项。新增测试后记录当次计数。常用定向回归如下。

```bash
(cd backend && node --import tsx --test test/browser-integration.test.ts test/resilience.test.ts)
(cd frontend && node --test tests/loginCard.test.mjs)
python3 -m unittest discover -s sandbox/tests -v
```

仅改 UI 时运行 `npm --prefix frontend run dev`，Vite 监听 `127.0.0.1:5173`，把 `/api` 和 WS 转发到 `127.0.0.1:8787`。使用独立的本地控制面和匹配的 `MUSE_PUBLIC_ORIGIN`。完整运行推荐使用下文 Compose 环境，避免开发服务器误连真实用户数据。

## 浏览器状态机与本次登录修复

- `startTask` 绑定聊天、窗口、起始 URL，任务由 `queued` 进入 `running`。复用窗口仍应访问新目标。子代理每次依据最新观察执行一个动作。快照引用在 DOM 被替换后失效。用户接管会切换控制方并递增 `controlEpoch`，释放后重新观察。
- 用户交互包括 `paused_login`、`paused_otp`、`paused_captcha`、`paused_question`。交互通常在两小时后过期。用户接管另有 `paused_takeover`。后台任务需要人工操作时应报告 `needs_user_action`。任务结束后状态为 `completed`、`failed` 或 `cancelled`。重启会使未结束任务中断。
- 仅保存到保险库可从 **Settings → Secure Store → Add login** 进入，走 `POST /api/browser/credentials`。这里不访问站点。任务里的 **Sign in & resume** 还要把凭据交给同来源页面，填入失败会撤销这次新建的条目。页面接收了填写动作也不能证明站点已认证。
- 旧版用 DOM 中存在密码框判断登录，在分步账号页遇到隐藏字段会等待超时。新版只认唯一可见可编辑的密码框。账号优先的页面显示 **Take over browser**，用户输入账号、到达密码页后点击 **Done**，助手重新识别页面并显示新的保险库卡片。也可手动完成整个登录。多个密码框等不明确场景交给用户。验证码和人机校验保留人工流程。
- 只允许对当前登录交互和匹配的 frame origin 填写。`409 LOGIN_FORM_NOT_READY` 表示先核对当前页面、控制权和交互是否已失效。不要把异常原文、请求体、密码或 OTP 写入日志、聊天、模型及 SSE。保险库元数据包括站点、标签与脱敏用户名，密文绑定记录 ID 及 origin。
- 登录回归需覆盖隐藏字段、只读字段、同名字段、来源变化、旧卡重复提交、接管恢复和失败回滚。使用合成账号。具体第三方登录、挑战页面和长期会话需要另行验收。

## 数据与副作用

| 数据 | 所在位置与维护要点 |
|---|---|
| 聊天、工具、附件索引、审批、定时任务、会话 | 数据根目录下 `control-plane/muse.db`，使用 SQLite WAL。新建表见 `db.ts` 的 SCHEMA，旧表升级看 `migrate()` 与 `PRAGMA user_version`。新增列需验证空库与旧库升级 |
| 上传、缩略图、记忆 | 控制面私有目录 `control-plane/attachments`、`control-plane/browser-thumbnails`。用户文件在 `home`，沙盒中为 `/home/hatch`。附件每个上限 8 MiB，每条消息最多 6 个。聊天附件与浏览器网页上传是两种能力 |
| 保险库与浏览器 | `secure_credentials` 保存加密内容，`browser-profile`、`browser-profiles` 保留浏览器状态，`browser-downloads` 独立管理。删除保险库记录不会清除站点 Cookie。密钥应单独备份。直接更换 `MUSE_VAULT_KEY` 会使原密文无法读取 |
| 动作记录 | `browser_tasks`、`browser_task_steps`、`browser_interactions` 与 `browser_writes`。用状态、时间、错误码和动作计数排障。真实页面内容与原稿可能在任务字段内，勿导出整行 |
| 临时资源 | `execd` 和 `browser-sock` 仅承载运行时套接字。`resume` 存放就绪证明。不要把套接字当成可移植状态复制 |

单个空白 textarea 支持 `formText`，目标及原稿合计上限 4000 个 UTF-16 单元。提交前核对来源、空白与原文，提交后检查页面反馈。写入按来源和规范化文本做指纹，`pending` 表示占位，`sent` 表示准备发送或已发送，`verified` 表示页面核验通过，`unknown` 要人工核对。相同已核验原稿 24 小时内会被拦截。若遇到 `write_unknown`，先只读核实站点记录，不能因没看到回执就再次提交。富文本、自动保存和跨设备持久化仍需特定站点验证。

## 从空机到可运行环境

在独立 Linux 测试主机上安装 Docker Engine、Compose v2、iptables 和反向代理。Compose 固定容器名、端口与网桥，避免在已有生产栈的同一台主机启动第二套。安装根目录由部署用户管理。以下命令假定使用 Bash，且当前目录是仓库根目录。

```bash
export MUSE_ROOT=/opt/muse-clone
export MUSE_ENV_FILE="$MUSE_ROOT/.env"
export MUSE_DATA_DIR="$MUSE_ROOT/data"
umask 077
mkdir -p "$MUSE_DATA_DIR"/{control-plane/{attachments,browser-thumbnails},home/.hatch-db-change-signals,resume,execd,browser-sock,browser-profile,browser-profiles,browser-downloads}
# 仅在新建的数据目录执行，运行时容器使用 UID/GID 1000
sudo chown -R 1000:1000 "$MUSE_DATA_DIR"
if [ ! -e "$MUSE_ENV_FILE" ]; then
  install -m 600 .env.example "$MUSE_ENV_FILE"
fi
```

在受保护的配置文件内替换全部占位符。`DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`、`DEEPSEEK_API_KEY` 控制模型访问。`MUSE_SESSION_SECRET` 和 `MUSE_VAULT_KEY` 应分别生成独立随机值，例如用 `openssl rand -hex 32`。`MUSE_PUBLIC_ORIGIN` 填浏览器实际访问的协议、域名和非默认端口，不带路径或尾斜杠。HTTPS 设置 `COOKIE_SECURE=true`。`MUSE_ADMIN_PASSWORD_HASH` 需要项目的 scrypt 格式，已编译后可在受信终端使用以下命令，生成的哈希只写入该配置文件对应行。

```bash
read -rs -p 'New admin password: ' NEW_ADMIN
printf '%s' "$NEW_ADMIN" | node --input-type=module -e '
  import fs from "node:fs"
  import { hashPassword } from "./backend/dist/auth.js"
  const file = process.env.MUSE_ENV_FILE
  const current = fs.readFileSync(file, "utf8")
  const password = fs.readFileSync(0, "utf8")
  if (!password || !/^MUSE_ADMIN_PASSWORD_HASH=replace_with_scrypt_hash$/m.test(current)) process.exit(1)
  fs.writeFileSync(file, current.replace(/^MUSE_ADMIN_PASSWORD_HASH=.*$/m, "MUSE_ADMIN_PASSWORD_HASH=" + hashPassword(password)))
'
unset NEW_ADMIN
```

仅在首次配置时使用这段命令。它拒绝覆盖已有哈希。不要把真实密钥放进命令行参数、聊天或仓库。生产配置与保密备份放在源码目录之外。

```bash
docker compose --env-file "$MUSE_ENV_FILE" config --quiet
docker compose --env-file "$MUSE_ENV_FILE" build
# 先核对宿主机网桥、网段和维护授权，以下脚本会改宿主机防火墙
sudo bash deploy/scripts/setup-sandbox-egress-firewall.sh
docker compose --env-file "$MUSE_ENV_FILE" up -d --wait --no-build
docker compose --env-file "$MUSE_ENV_FILE" ps
curl -fsS http://127.0.0.1:8787/api/health
```

如果修改了端口，替换示例中的 `8787`。按 `deploy/nginx/` 模板替换自己的域名和证书路径，保留 API 流式转发、WebSocket Upgrade 和请求体限制。发布前检查配置和 HTTPS。在授权的宿主机上按需安装 `deploy/systemd/` 中的防火墙服务，确认重启后隔离策略仍生效。保留只读根文件系统、非 root、能力限制、seccomp 和 Chromium 沙盒。

## 升级、验收及回滚

1. 对比线上代码、当前目标提交和 Compose 配置。记录现有分支、提交、镜像 ID，给旧镜像加可回滚的本地标签。新建权限受限的备份目录。数据库使用 SQLite 在线备份并核查副本，例如下方命令。浏览器资料等可变文件需要一致性快照或停写后备份。保护好原配置和密钥。
2. 查是否存在运行中、等待登录、接管中的任务及活跃工具。遇到有用户操作的窗口，待其结束或明确同意中断后再发布。下方查询只显示数量。
3. 在目标提交构建。前端嵌入 `control-plane` 镜像，浏览器协议有变化时配套更新 `muse-browser`。沙盒无变化时无需重启。部署前再次核对任务，随后用 `docker compose --env-file "$MUSE_ENV_FILE" up -d --wait --no-build --no-deps muse-browser control-plane` 更新两项服务。
4. 检查三个容器健康、`/api/health` 的 `ok` 和 `sandboxReady`，未登录访问 `/api/browser/windows` 应为 401。登录后检查 `sidecarReady`、`vaultAvailable`，刷新确认新版静态资源已加载。若反向代理独立托管前端，核对公网首页引用的 JS 与构建产物哈希，保留会话草稿隔离和上一版静态资源用于回滚。用测试账号执行下表中的验收。
5. 回滚时恢复旧版 Compose 定义和匹配的镜像标签，重新创建受影响的服务并重复健康检查。先确认数据库向后兼容。若确需恢复快照，先停写、保全现状并确认快照后新增数据的处理方案，连同附件和对应密钥一致恢复。不要把旧库直接覆盖到在线 WAL 库。

```bash
python3 - "$MUSE_DATA_DIR/control-plane/muse.db" <<'PY'
import pathlib, sqlite3, sys
path = pathlib.Path(sys.argv[1]).resolve()
db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
for label, query in [
    ("active tasks", "SELECT count(*) FROM browser_tasks WHERE status NOT IN ('completed','failed','cancelled')"),
    ("user windows", "SELECT count(*) FROM browser_windows WHERE status='open' AND controller='user'"),
    ("running tools", "SELECT count(*) FROM tool_calls WHERE status='running'"),
]:
    print(label, db.execute(query).fetchone()[0])
PY
```

```bash
umask 077
mkdir -p "$MUSE_ROOT/backups"
backup=$(mktemp -d "$MUSE_ROOT/backups/pre-release.XXXXXXXX")
git rev-parse HEAD > "$backup/commit"
docker inspect --format '{{.Name}} {{.Image}}' muse-control-plane muse-browser muse-sandbox > "$backup/images"
while read -r name image; do
  docker tag "$image" "rollback${name}:$(basename "$backup")"
done < "$backup/images"
python3 - "$MUSE_DATA_DIR/control-plane/muse.db" "$backup/muse.db" <<'PY'
import pathlib, sqlite3, sys
src = sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
assert dst.execute("PRAGMA quick_check").fetchone() == ("ok",)
dst.close()
src.close()
PY
```

| 验收场景 | 通过条件 |
|---|---|
| 主聊天与侧聊 | 两个会话独立，流式回答可停止，刷新后最新消息存在，工具与审批状态一致 |
| 点击和回读 | 合成页新增两次再删除一次，数量为 0 → 2 → 1，无重复动作，要求单行时保留格式 |
| 登录和接管 | 账号页无密码提交入口，交还控制后新卡对应当前域名，失效时出现明确提示，取消后不再执行 |
| 文件与定时任务 | 小文件写入测试沙盒，附件可预览，定时任务读取自身指令，测试完成后清理测试任务 |
| 写入与断线 | 测试账号新增一次，刷新后原文仍在。模拟断线后不得自动重发。禁止对个人数据做试写 |

## 常见故障与下一步

- **页面能开但浏览器不可用**。区分控制面健康与浏览器就绪。按顺序核查容器、套接字挂载与属主、Chromium 沙盒和内存水位。默认最多 2 个窗口、每窗 3 个标签。画面不可用时另查 WS、Origin、会话和代理升级头。
- **保存或登录失败**。先区分独立保存和任务登录。核对 `vaultAvailable`、当前站点、字段可见性、控制权和交互是否过期。旧任务需检查页面状态后再决定是否重试。
- **模型无响应或任务停住**。检查 `llm.ts` 中首个有效输出、空闲和总超时，默认分别为 60、30、180 秒。浏览器任务有 40 步及 15 分钟预算，人工暂停单独计时。若出现 `no_progress`，先用合成页验证动作前后 DOM 变化。
- **还未覆盖的能力**。左栏没有完整的 Spaces 创建与托管，本地浏览器扩展、网页上传和多用户隔离尚未实现。可优先增加授权测试账号的多步登录实测、异步保存后刷新校验及长期成功率统计。对比不同模型时保留失败样本、样本量、P50/P95 和误写次数。
- **交付记录**。注明提交及镜像、复现路径、实际通过与失败项、数据变动、未上线部分、回滚位置和下一项可验证改动。只保留排障必需的脱敏元数据。
