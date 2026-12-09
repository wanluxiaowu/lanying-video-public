#!/usr/bin/env bash
# 澜影 · Linux 一键部署（Debian / Ubuntu / 其它 systemd 发行版）
# 用法：把整个项目目录传到服务器，cd 进去后执行
#     sudo bash deploy/deploy.sh
# 作用：装 Node（如缺）→ 建服务用户 → 部署到 /opt/haishi-video → 开机自启 → 打印访问地址
set -euo pipefail

APP_DIR="/opt/haishi-video"
SVC_USER="haishi"
PORT="${PORT:-8899}"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { printf '\033[36m[部署]\033[0m %s\n' "$*"; }
err() { printf '\033[31m[错误]\033[0m %s\n' "$*" >&2; }

[ "$(id -u)" -eq 0 ] || { err "请用 root 运行：sudo bash deploy/deploy.sh"; exit 1; }

# ---------- 1. Node ----------
need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$major" -ge 18 ]; then need_node=0; log "已装 Node $(node -v)"; fi
fi
if [ "$need_node" -eq 1 ]; then
  log "安装 Node.js 20（NodeSource）…"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y curl ca-certificates
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  else
    err "不认识的包管理器，请先手动安装 Node 18+"; exit 1
  fi
fi

# ---------- 1.5 ffmpeg（下载转 MP4 用） ----------
if ! command -v ffmpeg >/dev/null 2>&1; then
  log "安装 ffmpeg（下载转 MP4 需要）…"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get install -y ffmpeg
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y ffmpeg
  else
    log "跳过：请手动安装 ffmpeg，下载会退化成 .ts"
  fi
else
  log "已装 ffmpeg"
fi

# ---------- 2. 用户 ----------
# 有些发行版不会自动建同名组，先显式建组，否则 systemd 的 Group= 会找不到
if ! getent group "$SVC_USER" >/dev/null 2>&1; then
  log "创建用户组 $SVC_USER"
  groupadd --system "$SVC_USER" 2>/dev/null || groupadd -r "$SVC_USER" 2>/dev/null || true
fi
if ! id "$SVC_USER" >/dev/null 2>&1; then
  log "创建服务用户 $SVC_USER"
  useradd --system --gid "$SVC_USER" --home "$APP_DIR" --shell /usr/sbin/nologin "$SVC_USER" 2>/dev/null \
    || useradd -r -g "$SVC_USER" -d "$APP_DIR" -s /sbin/nologin "$SVC_USER"
fi

# ---------- 3. 拷贝代码 ----------
mkdir -p "$APP_DIR"
if [ "$SRC_DIR" = "$APP_DIR" ]; then
  # 已经解压到 /opt/haishi-video（最常见的情况）：原地部署，不拷贝，避免 rsync 源和目标是同一目录
  log "源码已在 $APP_DIR，跳过拷贝"
else
  log "部署到 $APP_DIR（从 $SRC_DIR）"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete \
      --exclude '.git' --exclude 'data' --exclude 'shots' --exclude 'tools' \
      --exclude 'bin' --exclude 'dist' --exclude '*.cmd' --exclude '*.png' \
      "$SRC_DIR"/ "$APP_DIR"/
  else
    cp -r "$SRC_DIR"/. "$APP_DIR"/
    rm -rf "$APP_DIR/.git" "$APP_DIR/shots" "$APP_DIR/tools" "$APP_DIR/bin" "$APP_DIR/dist"
  fi
fi
mkdir -p "$APP_DIR/data"
chown -R "$SVC_USER:$SVC_USER" "$APP_DIR"
chmod 750 "$APP_DIR"
chmod 700 "$APP_DIR/data"

# ---------- 4. 端口检查 ----------
# 重复部署时旧进程还占着端口。不要依赖 list-unit-files 的判断（在部分环境匹配不到），
# 直接尝试停止；退出时要写 5MB 索引快照，端口可能要几秒才释放，所以轮询等待。
log "停止已在运行的 haishi 服务（等待端口释放）"
systemctl stop haishi 2>/dev/null || true
sleep 2
port_free=0
for i in $(seq 1 20); do
  if ! ss -ltn 2>/dev/null | grep -q ":$PORT "; then port_free=1; break; fi
  sleep 1
done
if [ "$port_free" -ne 1 ]; then
  # 兜底：可能是手工 node server/index.mjs 起的进程占着
  log "端口仍被占用，尝试结束手工启动的 node 进程"
  pkill -f 'server/index.mjs' 2>/dev/null || true
  for i in $(seq 1 10); do
    if ! ss -ltn 2>/dev/null | grep -q ":$PORT "; then port_free=1; break; fi
    sleep 1
  done
fi
if [ "$port_free" -ne 1 ]; then
  err "端口 $PORT 被其它程序占用：ss -ltnp | grep :$PORT"
  err "换个端口：PORT=9000 sudo -E bash deploy/deploy.sh"
  exit 1
fi

# ---------- 5. systemd ----------
log "安装 systemd 服务"
sed "s#/opt/haishi-video#$APP_DIR#g; s#^Environment=PORT=.*#Environment=PORT=$PORT#" \
  "$SRC_DIR/deploy/haishi.service" > /etc/systemd/system/haishi.service
systemctl daemon-reload
systemctl enable haishi >/dev/null 2>&1 || true
systemctl restart haishi

sleep 2
if ! systemctl is-active --quiet haishi; then
  err "服务没起来，看看日志： journalctl -u haishi -n 50 --no-pager"
  exit 1
fi

# ---------- 6. 防火墙 ----------
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  log "放行 ufw 端口 $PORT"
  ufw allow "$PORT"/tcp >/dev/null || true
fi

# ---------- 7. 结果 ----------
KEY="$(node -e "const c=require('$APP_DIR/config/sources.json');console.log(c.site.accessKey||'')" 2>/dev/null || true)"
IP="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"

echo
echo "────────────────────────────────────────────"
log "部署完成"
echo "  服务状态 : $(systemctl is-active haishi)   （开机自启已开）"
echo "  日志     : journalctl -u haishi -f"
echo "  访问地址 : http://$IP:$PORT"
if [ -n "$KEY" ]; then
  echo "  家庭口令 : $KEY"
  echo "  免输链接 : http://$IP:$PORT/?k=$KEY"
else
  echo "  家庭口令 : 未设置（建议到 /sources 页面开启）"
fi
echo
echo "  想让家人用域名 + HTTPS，二选一："
echo "    Caddy : apt install caddy  →  把 deploy/Caddyfile 里的域名改成你的，覆盖 /etc/caddy/Caddyfile"
echo "    Nginx : 参考 deploy/nginx.conf，再 certbot --nginx"
echo "  注意：国内服务器用域名访问需 ICP 备案，用 IP:端口 一般不受限。"
echo "────────────────────────────────────────────"
