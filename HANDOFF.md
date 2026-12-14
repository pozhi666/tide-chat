# Tide Chat 开发交接

代码版本 1.52.1 · 中文 Web / PWA 即时通讯

本文记录本地开发、测试和自托管要点。历史版本验收记录仅供参考。

## 1.51.1 增量：频道预览

从「发现」点公开频道，可预览最近发布，只有点「订阅频道」才加入。私密频道不会被新增到发现结果。频道正文与讨论继续分开；订阅者可调通知与取消订阅，仍不能发布频道消息。此版未更改数据库表结构。下文 1.51.0 验收及部署记录保留为交接基线。

## 接手第一天

1. 用下方命令启动本地副本，在两个独立浏览器配置中各注册一个账号。不要在有真实用户的环境做写入测试。
2. 对照第 3 节走一遍找人、建群、发消息和收起会话。建群需再准备一名好友。长昵称和手机窄屏要一起测。
3. 先跑改动涉及的测试，再按第 5 节发布。项目约定是**每个正式打出的应用版本都推到 Railway，并核验线上版本**。
4. 部署到已有 Railway 实例时，请另行取得该项目和备份的访问权。包内没有线上数据库、用户上传、运行密钥、登录凭据或 Git 历史。

产品目标是适合中文用户的 Telegram 式即时通讯体验。用户优先关注功能是否能完整走通、好友与群聊是否好用，以及前端细节。保留现有账号、聊天记录、草稿、未读和权限边界。当前交付形态为浏览器应用，未包含原生客户端。

## 1. 本地启动

推荐 Node.js 24，与 Railway 镜像保持一致。项目根目录应直接看到 package.json。默认单实例使用 SQLite，前端使用原生 ES Module，无需构建。

**macOS、Linux 或 Git Bash**

```bash
node -v
HOST=127.0.0.1 PORT=3000 bash start.sh
```

启动脚本可从 vendor/ws 准备依赖。另开终端运行健康检查。

```bash
curl -fsS http://127.0.0.1:3000/api/health
```

**Windows PowerShell**

```powershell
$env:HOST = "127.0.0.1"
$env:PORT = "3000"
npm ci --omit=dev --omit=optional
npm start
```

打开 [本地首页](http://127.0.0.1:3000)，健康检查应包含 ok 为 true、version 与 package.json 一致、db 为 ok。停止用 Ctrl+C。仅在本机使用开发配置。新建公网实例应设 NODE_ENV=production，按 [运维说明](docs/operations.md) 配置管理员及 PUBLIC_URL。

配置入口在 server/config.js。系统环境变量优先于根目录 .env，示例见 .env.example。隔离环境时要分别设置 DATA_DIR、DB_PATH、UPLOAD_DIR。只改 DATA_DIR 仍可能读取默认的 data/tide.db 和 uploads。

## 2. 代码地图

| 要改什么 | 从哪里看 | 注意点 |
| --- | --- | --- |
| 页面结构与样式 | public/index.html、public/css/app.css | 760px 及以下在会话列表和聊天间整页切换，检查底栏、安全区、软键盘和深色主题 |
| 会话列表与交互 | public/js/app.js 中的 enterApp、renderRoomList、bindChatRow、openRoom | S.unread 保存实时未读，inboxState 保存账号会话偏好，手动未读不等于消息条数 |
| 找人、名片和好友 | public/js/search.js、app.js 中的 openSearch、openHandle、openProfileModal、openFriends | 搜索可模糊匹配，名片链接按用户名精确查找。好友备注仅供本人使用 |
| 消息、草稿和历史 | public/js/app.js、drafts.js、thread-drafts.js、history.js、crypto.js，均在 public/js 下 | 普通消息和私信解密后共用 renderChatText。主会话与话题草稿独立 |
| 请求与实时事件 | public/js/api.js、public/js/ws.js、server/api.js、server/ws-hub.js | HTTP 写入与 WebSocket 更新可能先后抵达。检查重复渲染、迟到响应和断线重连 |
| 服务与持久化 | server/index.js、config.js、db.js、repo.js、storage/，均在 server 下 | 默认 SQLite。PostgreSQL 仍属实验支持，改表需检查 server/schema.pg.sql 及两种存储的测试 |
| 附件、备份和通话 | server/uploads.js、server/backup.js、public/js/call.js、docs/sfu.md | 文件与数据库单独保存。多人通话默认 mesh，SFU 接入另见文档 |

查具体接口时从 server/api.js 中的路由字符串定位，再顺着 repo 和 ws-hub 看写入及广播。README 的早期版本说明保留历史背景，当前行为以源码和可重复测试为准。

## 3. 当前功能与验收路径

| 场景 | 操作和预期 |
| --- | --- |
| 个人名片 1.51 | A 在「我的 → 通用」复制名片链接。B 在未登录窗口打开，登录后应看到 A 的名片。链接形式为 /#/@用户名。单独发送本站链接会生成卡片。中文用户名、下划线、相同昵称和失效链接都要测 |
| 全局找人 | Ctrl+K 搜索 @用户名或昵称，选择「用户」只看账号。按回车打开名片，申请好友，对方同意后双方通讯录同步。GET /api/directory 使用 q 模糊查找或 handle 精确查找，需要登录，不列出访客 |
| 会话中心 1.50 | A 在桌面右键，手机左滑或长按。置顶、手动未读、收起应跨设备同步，B 的列表不变。从「全部 → 已收起」移回，确认历史仍在。收起不会退群或自动静音 |
| 群聊与权限 | A 邀请 B、C 两名好友建私密群。群主授予和撤销管理员、移出成员，检查各端列表及权限更新。频道普通订阅者不能直接发布频道消息 |
| 历史与弱网 | 搜索旧消息并跳转，回到最新。切换会话和话题，检查草稿隔离。断网后重连，确认重试不重复发送，撤回后的消息不会复现 |

会话设置通过 GET /api/inbox 和 PATCH /api/inbox/:id 同步，事件为 inbox:update。room_members 中的 inbox_pin、inbox_hidden、inbox_flag 分别保存置顶时间、收起和手动未读。不要把个人收起状态写成全局房间归档。

## 4. 测试

在独立开发目录执行 npm ci 安装测试依赖。浏览器测试依赖本机 Chrome 或 Chromium，puppeteer-core 不提供浏览器。下列命令建议逐条执行，避免并行任务抢占端口或造成时序波动。

```bash
npm ci
node test/run-tests.js
npm run test:social
npm run test:social-ui
npm run test:ui
node test/pg-storage-test.js
export CHROME_PATH="/实际路径/chrome"
npm run test:browser
node test/multitab-test.cjs
```

PowerShell 用 $env:CHROME_PATH 设置浏览器可执行文件路径。完整测试入口见 package.json 的 npm test。1.51.0 发布时记录了接口 119 项、前端 309 项、真实浏览器 131 项、好友界面 14 项、多标签页 10 项和 PG 存储 35 项。另跑过好友服务端测试和中文名片双账号流程。该记录不代表所有可选外部服务均已联调。

界面验收参考 [界面检查表](docs/ui-checklist.md)。至少检查 320px、390px 和桌面宽度，覆盖长昵称、暗色、空状态、键盘导航及触屏。手势回归要测左滑置顶后第一次轻点能进入，纵向滚动不会打开会话。

## 5. Railway 发布与回退

先在你自己的 Railway 账户选定项目、环境和服务，在运行脚本前设置 `RAILWAY_PROJECT_ID`、`RAILWAY_ENVIRONMENT_ID` 和 `RAILWAY_SERVICE_ID`。脚本不会依赖本地关联项目。

1. 对齐 package.json、package-lock.json 根版本、public/index.html 的资源参数及 public/sw.js 的缓存版本和预缓存 URL。更新 README，完成测试，保留上一版和数据备份。
2. 核对 Railway CLI 登录身份、目标服务、挂载到 /data 的持久卷和 PUBLIC_URL。脚本只上传运行时文件，使用 Dockerfile.railway。新增运行时目录或脚本时同步检查上传清单和 Docker COPY。
3. 在源码根目录运行下方命令。脚本使用 --detach，上传结束后继续查看 Railway 部署状态和日志，直至新部署 SUCCESS。

```bash
bash scripts/deploy-railway.sh
```

4. 成功后再运行以下检查。确认返回版本等于本次发布版本、数据库正常、线上资源与本地一致。再用浏览器检查旧标签刷新后是否加载新界面。

```bash
set -e
base=https://chat.example.com
version=$(node -p 'require("./package.json").version')
curl -fsS "$base/api/health"
for asset in js/app.js js/search.js css/app.css sw.js; do
  curl -fsS "$base/$asset?v=$version" | cmp - "public/$asset"
done
```

**数据保护与回退**

- Railway 启动入口 scripts/railway-entry.js 在 SQLite 模式下先执行 scripts/pre-upgrade-backup.js。默认库 /data/tide.db，附件 /data/uploads。已有非空数据库会生成 /data/tide-pre-upgrade/before-版本号.sqlite，同版本已有快照时跳过。
- 升级快照只含数据库，与运行数据在同一卷上。另行保留卷外备份，包括附件及必要配置。快照、.env、data、uploads、node_modules 和私钥均不应进入交付包。
- 发布失败先看构建日志、启动日志和健康检查。旧代码兼容当前表结构时，可恢复上一个已验证部署。代码回退不会自动恢复数据库。
- 数据恢复会影响快照之后的写入。先停止写入、保留当前数据副本，隔离验证快照和配套附件，确认恢复时间点及可能损失后再切换。不要用旧库直接覆盖正在运行的实例。恢复后复测登录、历史、附件和实时消息。

## 6. 建议下一轮

以下为开发建议，尚未作为本版功能验收。

1. **群组治理**。先盘点现有群主、管理员和成员权限，再补入群审批、群公告和操作记录。验收包含重复审批、被移出后重新加入、管理员权限实时撤销。
2. **频道订阅体验**。完善发现、订阅、通知偏好与退订路径。检查只读订阅者、发布者和讨论参与者各自可见的操作。
3. **前端维护**。逐步把名片和会话列表从 app.js 拆成独立模块。保留现有路由、事件和移动手势测试，新增模块记得加入 Service Worker 预缓存。

## v1.51.2：邀请链接

已补齐邀请链接接收端。在用户确认前，登录后调用只读邀请校验，仅返回名称、类型和本人是否已加入；确认时仍由服务端重新校验原邀请与入群资格。支持旧路径和哈希邀请链接，不改数据库结构或旧邀请有效期。

启动日志不再显示历史开发口令，应用访问日志不记录邀请码。生产管理员仍应通过本地交接命令授权至专用账号，启动文案不代表凭据状态。

## v1.51.3：管理邀请链接

从群资料或房间菜单进入邀请链接管理。沿用七天有效期；可重新复制以前的有效链接或停用单条链接。服务端对每个管理操作检查房间权限，使用既有到期字段记住停用状态，无表结构变更。确认入群与检查邀请码并更新使用数放在同一事务内。

## v1.51.4：群管理员

群聊资料新增可搜索的群管理员面板。任免沿用既有房间角色接口与成员角色事件，不新增全站权限或数据库字段。对方失去管理权限时，当前会话中打开的邀请链接管理面板会关闭；聊天和成员关系保持不变。

## v1.51.5：补看未读

有未读的已加入会话可通过长按或右键进入补看模式。服务端以当前用户的读取游标从主表与归档表查找第一条未读，之后复用按 ID 向后分页。补看不提前标已读或将实时消息插入旧窗口；回到最新时恢复常规聊天和阅读状态。无数据库结构变化。

## v1.51.6：直接点击未读数字

会话行用两个相邻的原生按钮区分打开会话和从未读开始；补看入口支持触控和键盘，列表重绘时保留对应控件焦点。普通会话打开方式、长按和滑动菜单保留。无服务端或数据库变更。

## v1.51.7：聊天主界面打磨

把会话身份区收成统一的可点击按钮。短纯文本使用保守的行内时间布局，回复、富文本、附件和较长文本继续沿用独立时间行。欢迎卡只用于真正的空会话，第一条消息出现即收起。无数据库或 API 变更。

## v1.51.8：手机底栏导航

四个手机主入口使用独立页面容器，不再将通讯录、发现和我的当作顶层弹窗。主入口替换当前列表历史项，从该页打开聊天压入一层，返回恢复原标签。二级操作仍复用现有弹窗，桌面保留原布局。不涉及接口或数据库。

## v1.51.9：到期、未读与底栏状态

秘密模式默认时长与已发消息到期记录解耦，开关不取消现有任务。普通打开会话时，未读超出最近页或第一条未读在视口上方，会进入补看；用户主动回到最新可清除未读。通讯录/发现的查询、筛选与滚动位置只在本次登录会话内保留，不跨账号。没有数据库迁移。

## v1.52.0：通话与私聊状态

单人拨号的 roomId 来自双方 DM，而非当前界面打开的房间。信令绑定通话与实际接听的连接，超时、挂断和断线会清理来电，其他无关标签页断开不应结束通话。远端语音及视频节点在统计刷新时保持稳定。实时在线状态事件可更新当前私聊的昵称与状态。无表结构变更。现有公网未配置 TURN 时，不应把本机通话验证当作跨网络音视频质量保证。

## v1.52.1：离线拨号、上线接听

单实例在私聊响铃期间有界保留主叫 offer 和 ICE，接收方 WebSocket 完成认证后补发，沿用原通话标识和 35 秒截止时间。群通话在注册时同步成员可见的进行中状态，客户端按房间分别展示。超过期限只保留未接记录，不回放信令。运行 `npm run test:call-browser` 可验证新登录接听、取消不重弹、超时未接和补入群通话。此回归不声称验证公网跨运营商的音视频传输。
