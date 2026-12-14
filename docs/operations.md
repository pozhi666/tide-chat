# Tide Chat 上线与管理员交接

## 发布前

1. 为部署准备独立的持久数据目录，备份旧实例的数据库、附件和密钥。不要复制开发用 `.env`、测试库或测试账号。
2. 公网设 `NODE_ENV=production`、实际 HTTPS `PUBLIC_URL`，确认容器内 `DATA_DIR`、`DB_PATH` 和 `UPLOAD_DIR` 都在同一个持久卷。未明确需要游客时关闭 `ALLOW_GUEST`。关闭 `TEST_HOOKS`。
3. 首次建库前可以通过托管平台的密钥管理设 `ADMIN_PASSWORD`（至少 16 个字符）。既有数据库上改这个环境变量不会替换密码或移交权限。

## 把既有账号交给管理员

以下是 **不提供公网接口** 的本地运维操作，仅支持 SQLite。先让所有者使用自己的密码完成注册，核对准确的站内用户名。操作前备份；在停止实例后执行，使用宿主机上的数据目录，或者将同一持久卷挂载到有 Node.js 的临时维护容器。不要误开一套新卷。

    node scripts/admin-handoff.js --db /data/tide.db --username example_user
    node scripts/admin-handoff.js --db /data/tide.db --username example_user --apply

第一条只读预览会显示数据库路径、账号 ID、用户名和现有角色。核对无误后才执行第二条。命令只提升该账号，不修改密码、两步验证、消息或其他账号；实际变更会注销该账号旧会话并写入审计。重新启动服务后，所有者使用原密码重新登录。已有管理员也可以通过管理后台筛选账号并确认变更，无需停机。

## 上线后验证

从能访问站点的一侧运行：

    npm run ops:smoke -- https://chat.example.com 1.37.0

脚本核对 HTTP、数据库、配置、静态资源版本及 WebSocket 心跳，不会创建账号或发消息。只有 HTTP 成功而 WebSocket 失败时，不能算实时聊天已验证。双人收发、上传下载、重启后的数据保留请在独立测试实例或经授权的临时测试房间验证，并清理测试数据。

Railway 请设置 `RAILWAY_DOCKERFILE_PATH=Dockerfile.railway`，并在平台上为单副本服务挂载 `/data`。该构建文件不声明 Railway 不支持的 Docker `VOLUME`，入口在挂载完成后处理目录权限，再以普通用户启动应用。沿用平台的 HTTPS 域名，并把健康检查路径设置为 `/api/health`。公网生产不应依赖临时公网隧道或试用额度。
