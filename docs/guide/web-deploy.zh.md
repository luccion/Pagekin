# 网页版部署（whiteverse.com/pagekin）

本文记录书童（Pagekin）网页版在一次具体部署中的形态：为什么可以做成小型构建、服务器上长什么样、怎样用饭岛（fandao.fun）账号做到「一户一档」，以及如何用一条命令更新。

线上地址：<https://whiteverse.com/pagekin/>

## 和桌面版的区别

桌面版是 Electron 应用（Chromium + Node）。网页版不需要 Electron 二进制，也不需要 `electron-builder`、Storybook、TypeScript、Playwright 等开发依赖：

- **渲染层**：`vite` 按普通网页打包到 `dist/`。
- **服务端**：`esbuild` 把 `web-host/server.ts` 和 `electron/` 里的主进程代码打成 `dist-web/server.js`，其中 `electron` 模块被替换成约 11 KB 的 [electron-shim.ts](../../web-host/electron-shim.ts)。
- **运行时依赖**只有四个包：`better-sqlite3`、`@lancedb/lancedb`、`apache-arrow`、`yauzl`（其余全部打进 `dist-web` 的 bundle）。
- `dist/` 的体积主要是字体（四个 CJK TTF 约 89 MB）；JS 只有几 MB。

`vite.web.config.ts` 的 `base` 可以用 `PAGEKIN_BASE` 覆盖，默认 `./`；部署到子路径时设为 `/pagekin/`（HTML、JS、CSS 里的字体地址都会跟着改写）。`src/dev/web-bridge.ts` 的 `/api/...` 请求也跟随 `import.meta.env.BASE_URL`。

## 线上拓扑

```
浏览器
  │  https://whiteverse.com/pagekin/
  ▼
nginx (whiteverse.com)
  │  location ^~ /pagekin/  →  proxy_pass http://127.0.0.1:5183/
  │  + HTTP Basic Auth (.htpasswd)
  ▼
pagekin-gateway  (PM2: pagekin-gateway, 127.0.0.1:5183)
  ├─ 静态文件：dist/（index.html、assets、fonts…）
  ├─ /api/auth/*      登录、会话、退出（调用饭岛后端）
  ├─ /api/*           校验会话 → 转发给对应用户的 Pagekin 进程
  └─ 每个饭岛 uid 一个子进程：
       node dist-web/server.js
       PAGEKIN_DATA_DIR=/www/wwwroot/pagekin/users/<uid>
       Unix socket: /tmp/pagekin-user-<uid>.sock
         ▼
     独立的 Pagekin web-host（原本的 server.ts），数据完全隔离
```

之所以每个用户单独起一个 `server.js` 子进程，是因为 Pagekin 的主进程代码是围绕「单用户单实例」写的（全局配置、当前项目数据库连接、向量库等都是模块级单例）。按 uid 拆进程是最稳妥的隔离方式，不要求改写这些内部状态。

### 服务器目录

```
/www/wwwroot/pagekin/
  releases/<timestamp>/dist/        本次发布的静态文件（不含 fonts 实体）
  releases/<timestamp>/dist-web/    gateway.js、server.js、worker 等
  dist → releases/<timestamp>/dist
  dist-web → releases/<timestamp>/dist-web
  dist/fonts → /www/wwwroot/pagekin/shared/fonts   字体共享，未变化不重复上传
  node_modules/                     最小运行时依赖（约 150 MB，主要是 lancedb 原生包）
  users/<饭岛 uid>/                  每个用户的数据目录（一户一档）
  users/.gateway-secret             Cookie 签名密钥（0600，首次启动自动生成）
  ecosystem.config.cjs              PM2 配置
  .htpasswd                         nginx Basic Auth
  .fonts-hash                       字体指纹，用于跳过未变化的字体上传
```

`dist`、`dist-web` 通过软链接指向最新 release，保留最近 5 个版本可手动回滚。

## 饭岛账号登录与一户一档

实现都在 [web-host/gateway.ts](../../web-host/gateway.ts)，渲染层入口在 [src/dev/web-auth.ts](../../src/dev/web-auth.ts)。

### 登录流程

1. 浏览器打开 `/pagekin/`。`main.tsx` 在安装网页桥之前先调用 `ensureWebAuth()`：
   - `GET /api/auth/session` 返回 200 → 直接进入应用；
   - 返回 401 → 显示登录表单（中/英/日文，跟随浏览器语言）。
2. 提交用户名/密码 → `POST /api/auth/login` → 网关请求饭岛后端 `POST /auth/login`。
3. 饭岛返回 `{ user, accessToken, refreshToken }`（外层包着 `{ code, message, data }`，网关会自动解包）。
4. 网关把 `{ uid, at, rt }` 放进 HMAC-SHA256 签名的 Cookie：
   `pagekin_auth=...; Path=/pagekin; HttpOnly; SameSite=Lax; Max-Age=30d; Secure`。
5. 之后每个 `/api/*` 请求：
   - 校验 Cookie 签名；
   - 用 access token 调饭岛 `GET /users/me`（结果按 token 缓存 60 秒），确认账号未被封禁且 uid 一致；
   - access token 过期（401）时，按 uid 串行调用 `POST /auth/refresh` 换新 token 并回写 Cookie；
   - 刷新失败则返回 401，渲染层重新弹出登录表单。
6. 退出登录：`POST /api/auth/logout` 清 Cookie，并尽力调用饭岛 `POST /auth/logout` 吊销 refresh token。作品菜单中的「退出登录（用户名）」调用它。

本次集成没有修改饭岛后端代码，复用了它现有的登录、刷新、登出和 `/users/me` 接口。为本地联调在**本地开发库**注册过一个测试账号（线上库未改）。

### 一户一档

- 每个饭岛 `uid` 映射到 `users/<uid>/`，作为该用户 Pagekin 的 `PAGEKIN_DATA_DIR`（书籍库在 `users/<uid>/books`）。
- 第一次访问时才启动该用户的 `server.js`，就绪后把请求（包括 SSE 事件流）代理过去。
- 空闲 2 小时（`PAGEKIN_IDLE_MS`）且没有进行中的请求时回收子进程；`PAGEKIN_MAX_USERS` 默认 20 个并发。
- 用户进程被回收后，下次访问会重新启动并读取同一个数据目录，数据不丢。
- 网关的会话缓存和子进程只存在内存里；重启网关不影响 Cookie（密钥在磁盘上），子进程会按需重新拉起。

### 登录页

登录页是 `web-auth.ts` 里用原生 DOM 渲染的轻量表单，不依赖 React，避免在登录前启动整个应用；登录成功后移除遮罩，再安装网页桥并渲染正常界面。

### 作品一律存在默认目录

网页版不向用户提供保存位置的选择，也不在任何地方留存用户选过的路径：

- `web-host/server.ts` 会设置 `PAGEKIN_WEB_MODE=1`，并把默认作品目录（`PAGEKIN_LIBRARY_ROOT`，即 `<dataDir>/books`）交给主进程。
- `project:create` 在网页版直接建在这个目录里，忽略渲染层传来的 `parentGrantId`；`dialog:select-folder` 的 `project-create` 只返回默认目录的授权，`project-open` 返回 `null`。
- `project:open` 在网页版拒绝默认目录之外的路径（`PROJECT_OPEN_OUTSIDE_LIBRARY_ROOT`）。
- `remembered-dialog.ts` 在网页版既不读取也不写入 `config.json` 的 `dialogDirectories`，所有系统/网页文件选择框都不再记住上次目录。
- 渲染层（`src/shared/web-deployment.ts` 的 `isWebDeployment()`）在网页版隐藏「保存位置」字段、「打开作品」「打开其他作品…」「导入旧项目副本」和书架上的「从最近项目移除」，新建作品对话框与小说拆解对话框只填名称即可创建。


## 自动部署脚本

脚本：[scripts/deploy-whiteverse.ps1](../../scripts/deploy-whiteverse.ps1)。在仓库根目录执行：

```powershell
# 正常发布：构建 + 上传 + 切换 + 重启 + 健康检查
.\scripts\deploy-whiteverse.ps1

# 只改了渲染层之外的代码，复用已有 dist / dist-web
.\scripts\deploy-whiteverse.ps1 -SkipBuild

# 字体没变时跳过字体上传（首次部署或换字体时不要加）
.\scripts\deploy-whiteverse.ps1 -SkipFonts

# 重设 Basic Auth 密码
.\scripts\deploy-whiteverse.ps1 -BasicAuthPassword 'new-password'
```

可调参数：`-Target`（ssh 配置别名，默认 `WhiteverseRoot`）、`-BasePath`（默认 `/pagekin/`）、`-RemoteRoot`（默认 `/www/wwwroot/pagekin`）、`-GatewayPort`（默认 `5183`）、`-FandaoApiUrl`（默认 `http://127.0.0.1:3000`）、`-BasicAuthUser`（默认 `pagekin`）。

脚本做的事：

1. `node scripts/build-web-host.mjs` + `vite build --config vite.web.config.ts`（`PAGEKIN_BASE=/pagekin/`）。
2. 把 `dist`、`dist-web` 复制到临时目录，删掉 `.map`，剔除 `dist/fonts`，打成 `pagekin-web.tar.gz`（约 4 MB）。
3. 计算字体目录指纹与服务器 `.fonts-hash` 比较，不同才打包上传 `pagekin-fonts.tar.gz`（约 53 MB）。
4. `scp` 上传后，在服务器上执行一个 bash 脚本：
   - 解包到 `releases/<时间戳>`，把 `release/dist/fonts` 指向 `shared/fonts`；
   - 原子切换 `dist`、`dist-web` 软链接；
   - 首次缺少运行时依赖时安装并编译（见下节）；
   - 写 `ecosystem.config.cjs`，`pm2 restart pagekin-gateway` 并 `pm2 save`；
   - 更新 nginx 的 `/pagekin/` location，`nginx -t` 后 reload；
   - 清理超过 5 个的旧 release；
   - 检查网关本地 `/api/health` 和公网返回码。
5. 第一轮部署若 `.htpasswd` 不存在，脚本会生成随机 20 位密码并打印出来（之后的部署保持原密码）。

脚本通过 stdin 把 base64 编码的远程脚本传给 `ssh`，避免 Windows 命令行 8191 字符上限；本脚本文件需保存为 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按 GBK 解析中文而报错。

## CentOS 7 上的特殊处理

线上服务器是 CentOS 7（glibc 2.17），有几处和本机不同：

- **Node**：系统默认 `node` 是 v14，实际使用 `/opt/node22/bin/node`（v22.23.3）。PM2 配置里显式指定了这个解释器。
- **better-sqlite3**：官方 prebuild（v13 / v11）需要 `GLIBC_2.29`，在这台机器上加载失败。网关使用源码编译的 `better-sqlite3@10.1.0`：脚本在 `/tmp/pagekin-runtime-build` 里用 `--ignore-scripts` 安装依赖，然后在 `/opt/rh/devtoolset-7`（gcc 7.3，支持 C++17）下用 node-gyp 编译，并删除 `prebuilds/` 让运行时加载 `build/Release/better_sqlite3.node`。API 上桌面版用到的 `pragma`、`transaction().immediate()`、`pluck`、`safeIntegers`、`backup`、`serialize` 等都存在。
- **@lancedb/lancedb**：安装的是 `linux-x64` 原生包，实测可以在 glibc 2.17 下加载。
- **nginx**：`/pagekin/` 使用 `location ^~`（不是普通前缀），否则 `/pagekin/assets/*.js`、`/pagekin/fonts/*.ttf` 会被 vhost 里已有的 `location ~* \.(css|js|ttf...)$` 正则抢走而 404。
- **Basic Auth 文件权限**：nginx worker 用户是 `www`，`.htpasswd` 必须是 `root:www 640`，否则会返回 500。

## 运维速查

```bash
# 进程状态与日志
pm2 list
pm2 logs pagekin-gateway --lines 100
cat /root/.pm2/logs/pagekin-gateway-out.log

# 网关健康检查
curl -s http://127.0.0.1:5183/api/health
curl -s -u pagekin:<密码> https://whiteverse.com/pagekin/api/health

# 每个用户的数据目录
ls /www/wwwroot/pagekin/users/

# 回滚：把软链接指向旧 release，再重启网关
ls -1dt /www/wwwroot/pagekin/releases/*
ln -sfn /www/wwwroot/pagekin/releases/<旧版本>/dist /www/wwwroot/pagekin/dist
ln -sfn /www/wwwroot/pagekin/releases/<旧版本>/dist-web /www/wwwroot/pagekin/dist-web
pm2 restart pagekin-gateway
```

### 去掉 Basic Auth（只保留饭岛登录）

编辑 `/www/server/panel/vhost/nginx/whiteverse.com.conf`，删掉 `/pagekin/` location 里的 `auth_basic` 与 `auth_basic_user_file` 两行，然后：

```bash
/www/server/nginx/sbin/nginx -t && /www/server/nginx/sbin/nginx -s reload
```

### 相关环境变量（`ecosystem.config.cjs`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `5183` / `127.0.0.1` | 网关监听地址 |
| `PAGEKIN_STATIC_DIR` | `../dist` | 静态文件目录 |
| `PAGEKIN_CHILD_SCRIPT` | `./server.js` | 每个用户拉起的 web-host |
| `PAGEKIN_USERS_DIR` | `../users` | 一户一档根目录 |
| `PAGEKIN_RENDERER_URL` | — | 传给用户进程的渲染地址，需与浏览器访问地址一致 |
| `FANDAO_API_URL` | `http://127.0.0.1:3000` | 饭岛后端地址（服务器内网直连，不经过 nginx） |
| `PAGEKIN_GATEWAY_SECRET` | `users/.gateway-secret` | Cookie 签名密钥 |
| `PAGEKIN_IDLE_MS` | `7200000` | 用户进程空闲回收时间 |
| `PAGEKIN_MAX_USERS` | `20` | 最大并发用户进程数 |
| `PAGEKIN_COOKIE_PATH` | `/pagekin` | 本地根路径调试时可设 `/` |
| `PAGEKIN_COOKIE_INSECURE` | — | 本地 http 调试时设为 `1` 去掉 Secure |

## 文件索引

| 文件 | 作用 |
| --- | --- |
| [web-host/gateway.ts](../../web-host/gateway.ts) | 多用户网关：饭岛鉴权、会话 Cookie、按 uid 拉起/回收 Pagekin 子进程、请求与 SSE 代理、静态文件 |
| [web-host/server.ts](../../web-host/server.ts) | 原单用户 web host；新增 `PAGEKIN_SOCKET`（Unix socket 监听），被网关按用户拉起 |
| [web-host/electron-shim.ts](../../web-host/electron-shim.ts) | 桌面主进程代码用到的 electron 最小替身 |
| [src/dev/web-auth.ts](../../src/dev/web-auth.ts) | 渲染层登录闸、登录表单、退出登录 |
| [src/dev/web-bridge.ts](../../src/dev/web-bridge.ts) | 浏览器 IPC 桥，API 路径跟随部署 base |
| [src/main.tsx](../../src/main.tsx) | Web 版先过登录闸再安装网页桥并渲染 |
| [src/components/stage/StageShell.tsx](../../src/components/stage/StageShell.tsx) | 作品菜单里的「退出登录」 |
| [vite.web.config.ts](../../vite.web.config.ts) | 网页构建配置，`PAGEKIN_BASE` 控制子路径 |
| [scripts/build-web-host.mjs](../../scripts/build-web-host.mjs) | esbuild 打包 `server`、`gateway` 及两个 worker |
| [scripts/deploy-whiteverse.ps1](../../scripts/deploy-whiteverse.ps1) | 构建 + SSH 部署 + PM2/nginx 更新 + 验证 |
