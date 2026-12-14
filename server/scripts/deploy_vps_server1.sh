#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/liveapp}"
REPO_URL="${REPO_URL:-https://github.com/trantuan2/server1.git}"
BRANCH="${BRANCH:-main}"
TMP_DIR="/tmp/s1_deploy_$$"

echo "============================================================"
echo "  SloMo Server 1 - One-Command VPS Deploy"
echo "  Repo   : $REPO_URL ($BRANCH)"
echo "  Target : $APP_DIR"
echo "============================================================"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

cd "$APP_DIR"

echo "[1/5] Tai ban code moi nhat tu GitHub..."
git clone --depth 1 -b "$BRANCH" "$REPO_URL" "$TMP_DIR"
COMMIT_SHORT="$(git -C "$TMP_DIR" log -1 --oneline)"
echo "  -> Commit: $COMMIT_SHORT"

echo "[2/5] Cap nhat web/dist, server/dist, voice-worker (giu nguyen DB, .env, media RAM disk, models, data, .venv)..."
rm -rf "$APP_DIR/web/dist"
cp -r "$TMP_DIR/web/dist" "$APP_DIR/web/dist"
cp -r "$TMP_DIR/web/src/." "$APP_DIR/web/src/"

cp -r "$TMP_DIR/server/src/." "$APP_DIR/server/src/"
rm -rf "$APP_DIR/server/dist"
cp -r "$TMP_DIR/server/dist" "$APP_DIR/server/dist"

if [ -d "$APP_DIR/voice-worker" ] && [ -f "$TMP_DIR/voice-worker/voice_engine.py" ]; then
  cp "$TMP_DIR/voice-worker/voice_engine.py" "$APP_DIR/voice-worker/voice_engine.py"
  if [ -f "$TMP_DIR/voice-worker/server.py" ]; then
    cp "$TMP_DIR/voice-worker/server.py" "$APP_DIR/voice-worker/server.py"
  fi
fi

mkdir -p "$APP_DIR/server/scripts" "$APP_DIR/server/nginx"
cp -r "$TMP_DIR/server/scripts/." "$APP_DIR/server/scripts/"
if [ -d "$TMP_DIR/server/nginx" ]; then
  cp -r "$TMP_DIR/server/nginx/." "$APP_DIR/server/nginx/"
fi
chmod +x "$APP_DIR/server/scripts/"*.sh

echo "[3/5] Kiem tra & duy tri toi uu VPS (TCP BBR + RAM Disk tmpfs + Nginx HTTP/2)..."
if [ "$(id -u)" -eq 0 ]; then
  bash "$APP_DIR/server/scripts/optimize_vps_network.sh"
else
  echo "  -> [INFO] Khong phai root, bo qua optimize_vps_network.sh (chay voi sudo neu can)."
fi

echo "[4/5] Khoi dong lai backend live-server va voice-worker bang PM2 (khong dung nohup)..."
pm2 restart live-server
if pm2 describe voice-worker >/dev/null 2>&1; then
  pm2 restart voice-worker
fi
sleep 2

echo "[5/5] Tu kiem tra sau deploy..."
echo ""
echo "=== KIEM TRA NHANH SAU DEPLOY ==="
echo "  Commit   : $COMMIT_SHORT"
echo "  TCP BBR  : $(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo 'N/A') / $(sysctl -n net.core.default_qdisc 2>/dev/null || echo 'N/A')"
echo "  RAM Disk : $(df -hT "$APP_DIR/server/media" 2>/dev/null | awk 'NR==2{print $2, $3, "(used " $4 ", free " $5 ")"}')"
echo "  Backend  : roomLastFinishRoundAt=$(grep -c 'roomLastFinishRoundAt' "$APP_DIR/server/dist/index.js" || true), notifyRoundResultStopMic=$(grep -c 'notifyRoundResultStopMic' "$APP_DIR/server/dist/services/voiceRelayService.js" || true)"
echo "  VoiceAI  : fast_commit=$(grep -c 'fast_commit_ready' "$APP_DIR/voice-worker/voice_engine.py" 2>/dev/null || true), port4010_procs=$(ps -ef | grep '[s]erver.py' | wc -l)"
pm2 list
