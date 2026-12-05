# mywebdav

基于 Cloudflare Workers 的免费 Google Drive WebDAV 桥接服务：将 Google Drive API 转换为标准 WebDAV 接口，无需为 Cloudflare 绑定银行卡开通 R2，直接复用 Google Drive 免费空间，开箱兼容 **Clash Mi**、rclone、macOS Finder、Windows 资源管理器、Infuse 等标准 WebDAV 客户端。

## 特性

- **完全免费**：Cloudflare Workers 免费套餐 + Google Drive 免费空间。
- **完整 WebDAV 协议支持**：`OPTIONS`、`PROPFIND`、`GET`（含 `Range` 断点续传）、`HEAD`、`PUT`（支持空文件、分片/大文件断点续传）、`MKCOL`、`DELETE`、`MOVE`、`COPY`（含递归复制目录）、`PROPPATCH`、`LOCK` / `UNLOCK`。
- **Clash Mi 友好**：默认挂载路径为 `/`，支持自动创建 `PUT` 缺失父目录，兼容常见备份/同步行为。
- **安全加固**：
  - 所有凭证通过环境变量 / Secret 注入，未配置 `USERS` 或 Google OAuth 凭证时自动 **Fail-Closed**（不内置共享凭证或默认密码）。
  - Basic Auth 使用 SHA-256 + 常量时间比较，避免密码与用户名时序侧信道泄露；所有 `401` 响应均携带符合 RFC 7235 的 `WWW-Authenticate` 头。
  - 严格校验并拦截路径穿越（`..`、`%2e%2e`、`.`、`%2f`、`%5c`、控制字符）以及跨源 / 越界 `Destination`。
  - 支持 `ROOT_ID` 将访问严格限制在指定文件夹（兼容共享云端硬盘 Shared Drive），不会越权访问整个 Google Drive。
  - 严格转义 XML 与浏览器目录页 HTML，移除未鉴权的外部图标代理。
- **零强制外部绑定**：默认使用 Isolate 内存缓存即可运行；如需跨节点缓存，可选绑定 Cloudflare `KV`。

---

## 快速开始

### 第 1 步：创建自建 Google OAuth 2.0 凭证（强烈推荐）

> **为什么建议自建凭证？** `rclone` 默认内置的共享 `client_id` 被全球用户共用，极易触发 Google Drive API `429 Too Many Requests` 限流。自建 OAuth 应用几乎免费且独享配额。

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建或选择一个项目。
2. 进入 **APIs & Services -> Library（API 和服务 -> 库）**，搜索并启用 **Google Drive API**。
3. 进入 **APIs & Services -> OAuth consent screen（OAuth 同意屏幕）**：
   - 选择 **External（外部）**，填写应用名称和联系邮箱后保存。
   - 如处于 **Testing（测试）** 状态，请在 **Test users** 中添加你自己的 Google 账号邮箱。
   - **重要提示**：Google 对处于 **Testing（测试）** 状态的外部 OAuth 应用，其 `refresh_token` 会在 **7 天后失效**。长期使用建议在配置完成后将发布状态切换为 **In production（已发布）**（个人自用无需通过验证，授权时点「高级 -> 继续前往」即可）。
4. 进入 **APIs & Services -> Credentials（凭据）** -> **Create Credentials -> OAuth client ID**：
   - Application type 选择 **Desktop app（桌面应用）**。
   - 创建后记录生成的 `Client ID` 和 `Client Secret`。

### 第 2 步：用本地 `rclone config` 获取 `REFRESH_TOKEN`

1. 在本地安装 [rclone](https://rclone.org/downloads/)（macOS 可执行 `brew install rclone`）。
2. 在终端运行：
   ```bash
   rclone config
   ```
3. 按提示操作：
   - 输入 `n` 新建 remote，名称任取（例如 `gdrive-dav`）。
   - Storage 类型选择 `drive`（Google Drive）。
   - `client_id>` 粘贴第 1 步获取的 **Client ID**。
   - `client_secret>` 粘贴第 1 步获取的 **Client Secret**。
   - `scope>` 选 `1`（Full access all files，或按需选择）。
   - 其余保持默认回车，在弹出的浏览器中登录 Google 账号完成授权。
4. 查看配置文件路径并提取 `refresh_token`：
   ```bash
   rclone config file
   ```
   打开输出的 `rclone.conf`，在 `token = {...}` JSON 中找到 `"refresh_token":"1//..."` 字段。

### （可选但强烈推荐）获取专用文件夹 `ROOT_ID`

为了安全，建议在 Google Drive 新建一个专用文件夹（例如 `WebDAV`），打开该文件夹后查看浏览器地址栏：

```text
https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz
                                       ^^^^^^^^^^^^^^^^^^^^^^^^^^^
                                       这一段就是 ROOT_ID
```

填入 `ROOT_ID` 后，WebDAV 根目录将被严格锁定在该文件夹内。

---

### 第 3 步：部署到 Cloudflare Workers

#### 方式 A：使用 Wrangler CLI 部署（推荐）

```bash
# 1. 安装依赖
npm ci

# 2. 登录 Cloudflare
npx wrangler login

# 3. 写入加密环境变量（Secrets）
npx wrangler secret put CLIENT_ID
npx wrangler secret put CLIENT_SECRET
npx wrangler secret put REFRESH_TOKEN
npx wrangler secret put USERS
# 可选：限制访问单个文件夹
npx wrangler secret put ROOT_ID

# 4. 部署 Worker
npm run deploy
```

> `USERS` 推荐填写 JSON 格式，例如：`{"admin":"你的强密码"}`（也支持简写 `admin:你的强密码` 或多用户 `u1:p1,u2:p2`）。

#### 方式 B：Cloudflare Dashboard 手动粘贴单文件脚本

1. 在本地构建单文件 Worker bundle：
   ```bash
   npm ci
   npm run build
   ```
   生成的单文件位于 `dist/worker.js`。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) -> **Workers & Pages -> Create -> Create Worker**。
3. 点击 **Edit code**，将 `dist/worker.js` 的全部内容粘贴进去并点击 **Deploy**。
4. 进入该 Worker 的 **Settings -> Variables and Secrets**，添加下表中的环境变量（敏感项请勾选 **Encrypt / Secret**）。

#### 方式 C：Cloudflare Git 自动部署

在 Cloudflare Dashboard 中直接连接本 GitHub 仓库，Cloudflare 会自动识别 `wrangler.jsonc` 并部署 `src/index.ts`，只需在后台填入下方环境变量即可。

---

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 | 示例 |
| :--- | :---: | :--- | :--- | :--- |
| `CLIENT_ID` | 是 | 无 | Google Cloud OAuth 2.0 Client ID | `123456-xxx.apps.googleusercontent.com` |
| `CLIENT_SECRET` | 是 | 无 | Google Cloud OAuth 2.0 Client Secret | `GOCSPX-xxxxxxxxxxxx` |
| `REFRESH_TOKEN` | 是 | 无 | 通过 `rclone config` 获取的 Refresh Token | `1//04xxxxxxxx` |
| `USERS` | 是 | 无 | WebDAV 账号密码（JSON 对象或 `user:pass`） | `{"admin":"Str0ngP@ss!"}` |
| `ROOT_ID` | 否 | `root` | 限制挂载的 Google Drive 文件夹 ID / 共享云端硬盘 ID | `1AbCdEfGhIjKlMn` |
| `PATH` | 否 | `/` | WebDAV 挂载前缀路径 | `/` 或 `/dav/` |
| `NAME` | 否 | `My WebDAV` | Basic Auth Realm 与浏览器目录页标题 | `My WebDAV` |
| `KV` (Binding) | 否 | 无 | 可选 KV Namespace 绑定，用于跨 Isolate 缓存元数据 | 绑定名 `KV` |

> 可复制 [.dev.vars.example](.dev.vars.example) 为 `.dev.vars` 进行本地调试（`.dev.vars` 已加入 `.gitignore`，切勿提交真实密钥）。

---

## 第 4 步：配置 Clash Mi 与其他客户端

### Clash Mi

1. 建议在 Cloudflare Worker 的 **Settings -> Domains & Routes** 中绑定一个**自定义域名**（例如 `webdav.yourdomain.com`）。中国大陆网络环境下 `*.workers.dev` 往往无法直连，绑定自定义域名连通性更稳定。
2. 在 Clash Mi 的 **备份 / 同步 -> WebDAV** 设置中填写：
   - **WebDAV 地址（URL）**：`https://webdav.yourdomain.com/`（如修改了 `PATH="/dav/"`，则填 `https://webdav.yourdomain.com/dav/`）
   - **用户名**：`USERS` 中设置的用户名（例如 `admin`）
   - **密码**：`USERS` 中设置的对应密码
3. 点击测试连接 / 上传备份即可。

### 上线后一键冒烟测试

仓库内置了零依赖的线上验证脚本，可自动测试鉴权、`OPTIONS`、`PROPFIND`、`MKCOL`、`PUT`、`GET`、`MOVE`、`DELETE` 并清理测试目录：

```bash
WEBDAV_URL="https://webdav.yourdomain.com/" \
WEBDAV_USER="admin" \
WEBDAV_PASS="你的密码" \
npm run verify:live
```

---

## 本地开发与测试

```bash
npm ci              # 安装依赖
npm run typecheck   # TypeScript 严格类型检查
npm test            # 运行 Vitest 自动化测试
npm run build       # 构建单文件 dist/worker.js
npm run dev         # 启动本地 Wrangler 开发服务（读取 .dev.vars）
```

---

## 常见问题排查

1. **用了一周后突然报错 `invalid_grant` / `400`**：
   Google Cloud OAuth 同意屏幕仍处于 **Testing（测试）** 模式，导致 `refresh_token` 7 天后过期。将其切换为 **In production** 后重新 `rclone config` 获取一次 `refresh_token` 并更新 Secret 即可。
2. **Clash Mi 提示连接超时**：
   多数是因为直接使用了 `*.workers.dev` 域名。请在 Cloudflare Workers 中绑定自定义域名。
3. **返回 `500 Server not configured`**：
   请检查 `USERS`、`CLIENT_ID`、`CLIENT_SECRET`、`REFRESH_TOKEN` 是否已配置且变量名完全一致，JSON 格式的 `USERS` 需使用双引号（如 `{"admin":"pass"}`）。
4. **返回 `401 Unauthorized`**：
   请核对客户端输入的用户名密码是否与 `USERS` 一致，注意不要包含多余空格或换行。
5. **无法下载 Google Docs / Sheets / Slides 文档**：
   Google Workspace 原生在线文档不是普通二进制文件，直接 WebDAV `GET` 会返回 `415 Unsupported Media Type`，普通上传的文件（zip、yaml、json、图片、视频等）均正常支持。

---

## 致谢与许可证

- 设计参考了开源项目 [ixiumu/google-drive-webdav-workers](https://github.com/ixiumu/google-drive-webdav-workers)（MIT License），并在此基础上使用模块化 TypeScript 重写并修复了冷启动 `PATH` 路由、`supportsAllDrives`、路径穿越校验、常量时间鉴权、目录递归复制、无限配额盘处理、目录删除缓存失效等边界问题。
- 本项目采用 [MIT License](LICENSE) 开源。
