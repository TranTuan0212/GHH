#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/liveapp}"
MEDIA_DIR="${MEDIA_DIR:-$APP_DIR/server/media}"
TMPFS_SIZE="${TMPFS_SIZE:-3G}"

echo "============================================================"
echo "  SloMo Server 1 - Network & Storage Optimizer"
echo "  (TCP BBR + tmpfs RAM Disk + Nginx HTTP/2 Direct HLS)"
echo "============================================================"

if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] Hay chay script nay voi quyen root (sudo bash $0)"
  exit 1
fi

# ------------------------------------------------------------
# 1. Bat TCP BBR + tinh chinh socket buffer chong nghen 4G/khac mang
# ------------------------------------------------------------
echo ""
echo "[1/3] Cau hinh TCP BBR & Socket Buffer..."
modprobe tcp_bbr 2>/dev/null || true

SYSCTL_FILE="/etc/sysctl.d/99-slomo-bbr.conf"
cat > "$SYSCTL_FILE" <<'EOF'
# SloMo Server 1: chong rot toc do 4G/khac mang, giu bang thong 1080p120 on dinh
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 33554432
net.core.wmem_max = 33554432
net.core.rmem_default = 1048576
net.core.wmem_default = 1048576
net.ipv4.tcp_rmem = 4096 131072 33554432
net.ipv4.tcp_wmem = 4096 131072 33554432
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_notsent_lowat = 16384
net.core.netdev_max_backlog = 16384
EOF

sysctl -p "$SYSCTL_FILE" >/dev/null
echo "  -> tcp_congestion_control = $(sysctl -n net.ipv4.tcp_congestion_control)"
echo "  -> default_qdisc          = $(sysctl -n net.core.default_qdisc)"

# ------------------------------------------------------------
# 2. Gan RAM Disk (tmpfs) cho media/replay (0ms I/O o dia)
# ------------------------------------------------------------
echo ""
echo "[2/3] Cau hinh RAM Disk tmpfs ($TMPFS_SIZE) tai $MEDIA_DIR..."
mkdir -p "$MEDIA_DIR"

if mountpoint -q "$MEDIA_DIR"; then
  echo "  -> $MEDIA_DIR da duoc mount san ($(df -hT "$MEDIA_DIR" | awk 'NR==2{print $2, $3}'))"
elif mountpoint -q "$MEDIA_DIR/replay"; then
  echo "  -> $MEDIA_DIR/replay da duoc mount san ($(df -hT "$MEDIA_DIR/replay" | awk 'NR==2{print $2, $3}'))"
else
  # Don file .ts/.m3u8 tam cu (khong dung neu FFmpeg dang ghi; mount tmpfs van an toan)
  rm -rf "$MEDIA_DIR/replay" "$MEDIA_DIR/live" 2>/dev/null || true
  mount -t tmpfs -o "size=$TMPFS_SIZE,mode=0755,noatime" tmpfs "$MEDIA_DIR"
  echo "  -> Da mount tmpfs $TMPFS_SIZE thanh cong."
fi

mkdir -p "$MEDIA_DIR/replay" "$MEDIA_DIR/live"
chmod 755 "$MEDIA_DIR" "$MEDIA_DIR/replay" "$MEDIA_DIR/live"

FSTAB_LINE="tmpfs $MEDIA_DIR tmpfs defaults,size=$TMPFS_SIZE,mode=0755,noatime 0 0"
if ! grep -Fq "$MEDIA_DIR" /etc/fstab; then
  echo "$FSTAB_LINE" >> /etc/fstab
  echo "  -> Da luu vao /etc/fstab (tu dong mount lai khi khoi dong lai VPS)."
else
  echo "  -> /etc/fstab da co cau hinh cho $MEDIA_DIR."
fi

# ------------------------------------------------------------
# 3. Toi uu Nginx: HTTP/2 + phuc vu truc tiep /replay/ va /live/ tu RAM Disk
# ------------------------------------------------------------
echo ""
echo "[3/3] Kiem tra & toi uu Nginx (HTTP/2 + sendfile truc tiep cho .ts/.m3u8)..."

NGINX_CONF=""
for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
  [ -f "$f" ] || continue
  if grep -q "slomoview.stream" "$f" 2>/dev/null; then
    NGINX_CONF="$(readlink -f "$f")"
    break
  fi
done

if [ -z "$NGINX_CONF" ] || [ ! -f "$NGINX_CONF" ]; then
  echo "  -> [INFO] Khong tim thay file Nginx cho slomoview.stream — bo qua buoc Nginx (Express van phuc vu tu RAM Disk binh thuong)."
else
  BACKUP_FILE="/tmp/nginx-slomo-backup-$(date +%s).conf"
  cp "$NGINX_CONF" "$BACKUP_FILE"
  echo "  -> File Nginx: $NGINX_CONF (backup: $BACKUP_FILE)"

  python3 - "$NGINX_CONF" "$MEDIA_DIR" <<'PYEOF'
import re, sys

conf_path, media_dir = sys.argv[1], sys.argv[2]
src = open(conf_path, 'r', encoding='utf-8').read()

# 1. Bat http2 tren cong 443 ssl neu chua co
src = re.sub(r'(listen\s+(?:\[::\]:)?443\s+ssl)(?!\s+http2)\b', r'\1 http2', src)

# 2. Xoa khoi cu neu da tung chay script nay
src = re.sub(r'\n?[ \t]*# BEGIN SLOMO_HLS_DIRECT[\s\S]*?# END SLOMO_HLS_DIRECT[ \t]*\n?', '\n', src)

hls_block = f"""
    # BEGIN SLOMO_HLS_DIRECT
    location ^~ /live/ {{
        rewrite ^/live/(.*)$ /replay/$1 last;
    }}

    location ^~ /replay/ {{
        root {media_dir};
        sendfile on;
        tcp_nopush on;
        tcp_nodelay on;
        add_header Access-Control-Allow-Origin "*" always;
        add_header Access-Control-Allow-Methods "GET, HEAD, OPTIONS" always;
        add_header Access-Control-Allow-Headers "*" always;

        location ~* \\.m3u8$ {{
            add_header Access-Control-Allow-Origin "*" always;
            add_header Access-Control-Allow-Methods "GET, HEAD, OPTIONS" always;
            add_header Access-Control-Allow-Headers "*" always;
            add_header Cache-Control "no-cache, no-store, must-revalidate" always;
            types {{ application/vnd.apple.mpegurl m3u8; }}
        }}

        location ~* \\.ts$ {{
            add_header Access-Control-Allow-Origin "*" always;
            add_header Access-Control-Allow-Methods "GET, HEAD, OPTIONS" always;
            add_header Access-Control-Allow-Headers "*" always;
            add_header Cache-Control "public, max-age=3600, immutable" always;
            types {{ video/MP2T ts; }}
        }}
    }}
    # END SLOMO_HLS_DIRECT
"""

# Chen vao dung server block HTTPS (sau tat ca cac dong listen 443)
matches = list(re.finditer(r'(listen\s+(?:\[::\]:)?443\b[^\n]*;)', src))
if matches:
    idx = matches[-1].end()
    src = src[:idx] + "\n" + hls_block + src[idx:]
    open(conf_path, 'w', encoding='utf-8', newline='\n').write(src)
    print("  -> Da chen cau hinh HTTP/2 + direct sendfile /replay/ & /live/ vao Nginx.")
else:
    print("  -> [INFO] Khong thay block listen 443 trong file Nginx, giu nguyen file.")
PYEOF

  if nginx -t; then
    systemctl reload nginx
    echo "  -> Nginx reload thanh cong (0 downtime)!"
  else
    echo "  -> [WARN] nginx -t bao loi! Tu dong khoi phuc file backup $BACKUP_FILE..."
    cp "$BACKUP_FILE" "$NGINX_CONF"
    nginx -t && systemctl reload nginx || true
    exit 1
  fi
fi

echo ""
echo "============================================================"
echo "  HOAN TAT TOI UU DUONG TRUYEN SERVER 1!"
echo "  - TCP Congestion : $(sysctl -n net.ipv4.tcp_congestion_control)"
echo "  - RAM Disk       : $(df -h "$MEDIA_DIR" | awk 'NR==2{print $2 " total, " $4 " free (" $1 ")"}')"
echo "============================================================"
