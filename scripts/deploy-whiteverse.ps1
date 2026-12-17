<#
.SYNOPSIS
  构建并部署 Pagekin（书童）网页版到 whiteverse.com/pagekin/。

.DESCRIPTION
  小型构建：
  - 渲染层由 vite 打包到 dist/（不含 docs、测试、Electron）
  - 服务端由 esbuild 打包到 dist-web/（gateway.js + server.js 等，不含 node_modules 里的桌面依赖）
  - 字体单独上传到 shared/fonts，未变化时跳过，日常推送只有几 MB
  - 运行时依赖只保留 better-sqlite3 / @lancedb/lancedb / apache-arrow / yauzl

  部署结构（服务器）：
    /www/wwwroot/pagekin/
      releases/<timestamp>/dist, dist-web
      dist -> releases/<timestamp>/dist        （dist/fonts 指向 shared/fonts）
      dist-web -> releases/<timestamp>/dist-web
      node_modules/                            （最小运行时依赖）
      users/<fandao uid>/                      （一户一档）
      ecosystem.config.cjs                     （PM2: pagekin-gateway）
      .htpasswd                                （nginx Basic Auth）

  鉴权：nginx Basic Auth + fandao.fun 账号登录（gateway 校验 JWT 并按 uid 分配独立数据目录）。

.EXAMPLE
  pwsh -File scripts/deploy-whiteverse.ps1
  pwsh -File scripts/deploy-whiteverse.ps1 -BasicAuthPassword 'new-password'
  pwsh -File scripts/deploy-whiteverse.ps1 -SkipBuild
#>
param(
  [string]$Target = 'WhiteverseRoot',
  [string]$BasePath = '/pagekin/',
  [string]$RemoteRoot = '/www/wwwroot/pagekin',
  [int]$GatewayPort = 5183,
  [string]$BasicAuthUser = 'pagekin',
  [string]$BasicAuthPassword = '',
  [string]$FandaoApiUrl = 'http://127.0.0.1:3000',
  [switch]$SkipBuild,
  [switch]$SkipFonts
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Invoke-Checked($file, $arguments) {
  & $file @arguments
  if ($LASTEXITCODE -ne 0) { throw "$file $($arguments -join ' ') 失败（退出码 $LASTEXITCODE）" }
}
function Invoke-Remote([string]$script) {
  $script = $script.Replace("`r`n", "`n")
  $bytes = [Text.Encoding]::UTF8.GetBytes($script)
  $b64 = [Convert]::ToBase64String($bytes)
  # 走 stdin 传脚本，避免 Windows 命令行长度上限（8191）截断。
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = $b64 | ssh -o BatchMode=yes $Target "tr -d '\r\n' | base64 -d | bash" 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  $output | ForEach-Object { Write-Host $_ }
  if ($code -ne 0) { throw "远程命令失败（退出码 $code）" }
  return $output
}

$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$staging = Join-Path $root '.deploy-staging'
$webArchive = Join-Path $root 'pagekin-web.tar.gz'
$fontsArchive = Join-Path $root 'pagekin-fonts.tar.gz'

Write-Step '检查 SSH 连通性'
Invoke-Checked 'ssh' @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', $Target, 'echo ssh-ok') | Out-Null

if (-not $SkipBuild) {
  Write-Step '构建网页版（vite + web host + gateway）'
  $env:PAGEKIN_BASE = $BasePath
  Invoke-Checked 'node' @('scripts/build-web-host.mjs')
  Invoke-Checked 'node' @('node_modules/vite/bin/vite.js', 'build', '--config', 'vite.web.config.ts') | Out-Null
}

if (-not (Test-Path (Join-Path $root 'dist/index.html'))) { throw '缺少 dist/index.html，请先构建' }
if (-not (Test-Path (Join-Path $root 'dist-web/gateway.js'))) { throw '缺少 dist-web/gateway.js，请先构建' }

Write-Step '打包（不含 sourcemap 与字体）'
if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
New-Item -ItemType Directory -Path $staging | Out-Null
Copy-Item -Recurse (Join-Path $root 'dist') (Join-Path $staging 'dist')
Copy-Item -Recurse (Join-Path $root 'dist-web') (Join-Path $staging 'dist-web')
Get-ChildItem $staging -Recurse -File -Filter *.map | Remove-Item -Force
$stagedFonts = Join-Path $staging 'dist/fonts'
if (Test-Path $stagedFonts) { Remove-Item -Recurse -Force $stagedFonts }
if (Test-Path $webArchive) { Remove-Item -Force $webArchive }
Invoke-Checked 'tar.exe' @('-czf', $webArchive, '-C', $staging, '.')

# 字体目录的指纹：本地计算，远端只存值
$fontsDir = Join-Path $root 'dist/fonts'
$fontLines = Get-ChildItem $fontsDir -Recurse -File | Sort-Object FullName | ForEach-Object {
  $relative = $_.FullName.Substring($fontsDir.Length + 1).Replace('\', '/')
  $hash = (Get-FileHash -Algorithm MD5 -LiteralPath $_.FullName).Hash.ToLowerInvariant()
  "${relative}:${hash}"
}
$fontsHash = [BitConverter]::ToString(
  [Security.Cryptography.MD5]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes(($fontLines -join "`n")))
).Replace('-', '').ToLowerInvariant()

$remoteFontsHash = ''
try {
  $remoteFontsHash = (ssh -o BatchMode=yes $Target "cat $RemoteRoot/.fonts-hash 2>/dev/null || true").Trim()
} catch { $remoteFontsHash = '' }
$fontsChanged = (-not $SkipFonts) -and ($remoteFontsHash -ne $fontsHash)

if ($fontsChanged) {
  Write-Step "打包字体并上传（指纹变化：$fontsHash）"
  $fontStage = Join-Path $staging 'fonts'
  New-Item -ItemType Directory -Path $fontStage | Out-Null
  Copy-Item -Recurse (Join-Path $fontsDir '*') $fontStage
  if (Test-Path $fontsArchive) { Remove-Item -Force $fontsArchive }
  Invoke-Checked 'tar.exe' @('-czf', $fontsArchive, '-C', $staging, 'fonts')
}

Write-Step '上传构建产物'
$remoteWeb = "/tmp/pagekin-web-$version.tar.gz"
Invoke-Checked 'scp' @('-o', 'BatchMode=yes', '-q', $webArchive, "${Target}:$remoteWeb")
if ($fontsChanged) {
  $remoteFonts = "/tmp/pagekin-fonts-$version.tar.gz"
  Invoke-Checked 'scp' @('-o', 'BatchMode=yes', '-q', $fontsArchive, "${Target}:$remoteFonts")
}

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$remote = @'
set -e
ROOT="__ROOT__"
BASE="__BASE__"
GW_PORT="__GW_PORT__"
VERSION="__VERSION__"
STAMP="__STAMP__"
REMOTE_WEB="__REMOTE_WEB__"
REMOTE_FONTS="__REMOTE_FONTS__"
FONTS_CHANGED="__FONTS_CHANGED__"
FONTS_HASH="__FONTS_HASH__"
AUTH_USER="__AUTH_USER__"
AUTH_PASS="__AUTH_PASS__"
FANDAO_API="__FANDAO_API__"

mkdir -p "$ROOT/releases" "$ROOT/users" "$ROOT/shared"

# --- 字体（共享，未变化就跳过） ---
if [ "$FONTS_CHANGED" = "1" ]; then
  rm -rf "$ROOT/shared/fonts.new"
  mkdir -p "$ROOT/shared/fonts.new"
  tar -xzf "$REMOTE_FONTS" -C "$ROOT/shared/fonts.new" --strip-components=1
  rm -rf "$ROOT/shared/fonts.old"
  if [ -d "$ROOT/shared/fonts" ]; then mv "$ROOT/shared/fonts" "$ROOT/shared/fonts.old"; fi
  mv "$ROOT/shared/fonts.new" "$ROOT/shared/fonts"
  rm -rf "$ROOT/shared/fonts.old"
  printf '%s\n' "$FONTS_HASH" > "$ROOT/.fonts-hash"
  rm -f "$REMOTE_FONTS"
fi
if [ ! -d "$ROOT/shared/fonts" ] || [ -z "$(ls -A "$ROOT/shared/fonts" 2>/dev/null)" ]; then
  echo "ERROR: 缺少字体文件，请去掉 -SkipFonts 重新部署" >&2
  exit 1
fi

# --- 解包新版本 ---
REL="$ROOT/releases/$STAMP"
mkdir -p "$REL"
tar -xzf "$REMOTE_WEB" -C "$REL"
rm -f "$REMOTE_WEB"
ln -sfn "$ROOT/shared/fonts" "$REL/dist/fonts"
ln -sfn "$REL/dist" "$ROOT/dist"
ln -sfn "$REL/dist-web" "$ROOT/dist-web"

# --- 最小运行时依赖（只在缺失时安装/编译） ---
if [ ! -f "$ROOT/node_modules/better-sqlite3/build/Release/better_sqlite3.node" ]; then
  echo "installing minimal runtime dependencies..."
  TMP=/tmp/pagekin-runtime-build
  rm -rf "$TMP" && mkdir -p "$TMP" && cd "$TMP"
  /opt/node22/bin/node /opt/node22/lib/node_modules/npm/bin/npm-cli.js init -y >/dev/null 2>&1
  PATH=/opt/node22/bin:$PATH /opt/node22/bin/node /opt/node22/lib/node_modules/npm/bin/npm-cli.js install \
    better-sqlite3@10.1.0 @lancedb/lancedb@0.22.3 apache-arrow@18.1.0 yauzl@3 \
    --ignore-scripts --no-audit --no-fund >/dev/null
  # CentOS 7 的 glibc 是 2.17，官方 prebuild 需要 2.29；用 devtoolset-7 从源码编译。
  (
    cd "$TMP/node_modules/better-sqlite3"
    source /opt/rh/devtoolset-7/enable
    /opt/node22/bin/node /opt/node22/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --release >/dev/null
    rm -rf prebuilds
  )
  rm -rf "$ROOT/node_modules"
  cp -a "$TMP/node_modules" "$ROOT/node_modules"
  rm -rf "$TMP"
fi

# --- PM2: 网关（每个用户按需拉起自己的 server.js 子进程） ---
cat > "$ROOT/ecosystem.config.cjs" <<EOF
module.exports = {
  apps: [{
    name: 'pagekin-gateway',
    script: 'dist-web/gateway.js',
    cwd: '$ROOT',
    interpreter: '/opt/node22/bin/node',
    max_memory_restart: '600M',
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '$GW_PORT',
      PAGEKIN_STATIC_DIR: '$ROOT/dist',
      PAGEKIN_USERS_DIR: '$ROOT/users',
      PAGEKIN_CHILD_SCRIPT: '$ROOT/dist-web/server.js',
      PAGEKIN_RENDERER_URL: 'https://whiteverse.com$BASE',
      FANDAO_API_URL: '$FANDAO_API',
      PAGEKIN_VERSION: '$VERSION'
    }
  }]
}
EOF
cd "$ROOT"
pm2 delete pagekin-web >/dev/null 2>&1 || true
pm2 delete pagekin-gateway >/dev/null 2>&1 || true
pm2 start ecosystem.config.cjs >/dev/null
pm2 save >/dev/null

# --- 清理旧版本，保留最近 5 个 ---
ls -1dt "$ROOT"/releases/* 2>/dev/null | tail -n +6 | xargs -r rm -rf

# --- Basic Auth ---
if [ -n "$AUTH_PASS" ] || [ ! -s "$ROOT/.htpasswd" ]; then
  if [ -z "$AUTH_PASS" ]; then AUTH_PASS="$AUTH_PASS_DEFAULT"; fi
  printf '%s:%s\n' "$AUTH_USER" "$(openssl passwd -apr1 "$AUTH_PASS")" > "$ROOT/.htpasswd"
  echo "AUTH_PASSWORD_SET:$AUTH_PASS"
fi
chown root:www "$ROOT/.htpasswd" 2>/dev/null || true
chmod 640 "$ROOT/.htpasswd"

# --- nginx：/pagekin/ -> gateway ---
CONF=/www/server/panel/vhost/nginx/whiteverse.com.conf
python3 - "$CONF" "$BASE" "$GW_PORT" <<'PY'
import re, sys
path, base, port = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(path, encoding="utf-8").read()
block = f'''    # ===== pagekin (书童) =====
    location = {base.rstrip("/")} {{
        return 301 {base};
    }}
    location ^~ {base} {{
        auth_basic "Pagekin";
        auth_basic_user_file /www/wwwroot/pagekin/.htpasswd;
        proxy_pass http://127.0.0.1:{port}/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        client_max_body_size 200m;
    }}
    # ===== /pagekin =====
'''
pattern = re.compile(r"    # ===== pagekin \(书童\) =====.*?    # ===== /pagekin =====\n", re.S)
if pattern.search(s):
    s = pattern.sub(block, s, count=1)
else:
    marker = "    access_log  /www/wwwlogs/whiteverse.com.log;"
    assert marker in s, "nginx marker not found"
    s = s.replace(marker, block + marker, 1)
open(path, "w", encoding="utf-8").write(s)
print("nginx location updated")
PY
/www/server/nginx/sbin/nginx -t >/dev/null
/www/server/nginx/sbin/nginx -s reload

echo "--- gateway health ---"
sleep 2
curl -s -m 8 "http://127.0.0.1:$GW_PORT/api/health" || true
echo
echo "--- deployed ---"
echo "release: $REL"
echo "users dir: $ROOT/users"
'@

$remoteHasHtpasswd = ((ssh -o BatchMode=yes $Target "test -s $RemoteRoot/.htpasswd && echo yes || echo no") -join '').Trim() -eq 'yes'
$authPassword = $BasicAuthPassword
if (-not $authPassword -and -not $remoteHasHtpasswd) {
  $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $authPassword = -join ((1..20) | ForEach-Object { $alphabet[(Get-Random -Maximum $alphabet.Length)] })
}

$fontsChangedFlag = if ($fontsChanged) { '1' } else { '0' }
$remote = $remote.Replace('__ROOT__', $RemoteRoot)
$remote = $remote.Replace('__BASE__', $BasePath)
$remote = $remote.Replace('__GW_PORT__', "$GatewayPort")
$remote = $remote.Replace('__VERSION__', $version)
$remote = $remote.Replace('__STAMP__', $timestamp)
$remote = $remote.Replace('__REMOTE_WEB__', $remoteWeb)
$remote = $remote.Replace('__REMOTE_FONTS__', "/tmp/pagekin-fonts-$version.tar.gz")
$remote = $remote.Replace('__FONTS_CHANGED__', $fontsChangedFlag)
$remote = $remote.Replace('__FONTS_HASH__', $fontsHash)
$remote = $remote.Replace('__AUTH_USER__', $BasicAuthUser)
$remote = $remote.Replace('__AUTH_PASS__', $authPassword)
$remote = $remote.Replace('__AUTH_PASS_DEFAULT__', $authPassword)
$remote = $remote.Replace('__FANDAO_API__', $FandaoApiUrl)

Write-Step '服务器上部署'
$remoteOutput = Invoke-Remote $remote
$authLine = ($remoteOutput | Where-Object { "$_" -like 'AUTH_PASSWORD_SET:*' } | Select-Object -First 1)
if ($authLine) {
  $generatedPassword = "$authLine".Substring('AUTH_PASSWORD_SET:'.Length)
  Write-Host "Basic Auth 已设置：$BasicAuthUser / $generatedPassword" -ForegroundColor Yellow
}

Write-Step '验证公网访问'
try {
  $health = curl.exe -s -m 10 "https://whiteverse.com$BasePath" -o NUL -w '%{http_code}'
  Write-Host "无认证访问 /pagekin/ -> HTTP $health（预期 401）"
} catch { }
Write-Host "完成：https://whiteverse.com$BasePath"

Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
Remove-Item -Force $webArchive -ErrorAction SilentlyContinue
Remove-Item -Force $fontsArchive -ErrorAction SilentlyContinue
