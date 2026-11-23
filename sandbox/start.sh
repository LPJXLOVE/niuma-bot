#!/usr/bin/env bash
# 启动虚拟显示器、窗口管理器、VNC（只听本机）、WebSocket 转发，最后启动守护进程
set -e
# 显示器要凭 cookie 才能连：Bot 的进程拿不到这个 cookie，连不上屏幕（看不到用户接管时输入的内容）
export XAUTHORITY="$HOME/.Xauthority"
rm -f "$XAUTHORITY"; touch "$XAUTHORITY"; chmod 600 "$XAUTHORITY"
xauth add "$DISPLAY" . "$(mcookie)" >/dev/null 2>&1 || true
# 容器重启（docker restart、Docker 或宿主机重启后自动拉起）时，上次留下的锁文件会让 Xvfb 拒绝启动，浏览器就不能用了
rm -f "/tmp/.X${DISPLAY#:}-lock" "/tmp/.X11-unix/X${DISPLAY#:}"
Xvfb "$DISPLAY" -screen 0 "$SCREEN_SIZE" -nolisten tcp -auth "$XAUTHORITY" &
for i in $(seq 1 50); do [ -e /tmp/.X11-unix/X${DISPLAY#:} ] && break; sleep 0.1; done
xsetroot -solid "#f6f6f7" 2>/dev/null || true
fluxbox >/dev/null 2>&1 &
# VNC 密码取 SANDBOX_TOKEN 的前 8 位（VNC 协议上限）；外部访问还需经过 Niuma Bot API 鉴权
mkdir -p ~/.vnc && x11vnc -storepasswd "${SANDBOX_TOKEN:0:8}" ~/.vnc/passwd >/dev/null 2>&1
x11vnc -display "$DISPLAY" -auth "$XAUTHORITY" -rfbauth ~/.vnc/passwd -rfbport 5900 -localhost -forever -shared -noxdamage -quiet >/dev/null 2>&1 &
websockify 0.0.0.0:6080 localhost:5900 >/dev/null 2>&1 &
exec node /opt/openbot/daemon.mjs
