#!/usr/bin/env bash
# 容器入口（root）：先把 Bot 的网络出口关起来，再降成 pwuser 启动一切。
#
# Bot 的命令以 uid 20000–59999 运行（见 run-as）。它们只能连本机回环：
#   - 出站只能经过守护进程里的代理（127.0.0.1:7071），代理按用户授权的域名放行（见 egress-proxy.mjs）
#   - 同一个 Docker 网络里的其他容器（数据库、Redis…）、DNS 也连不上
# 浏览器和守护进程是 pwuser，不受影响。
# 需要容器带 NET_ADMIN；没有（或内核不支持）时只打日志，代理变量照常设置，但不强制（health 报 advisory）。
set -u
BOT_UIDS=20000-59999
ok=1
for ipt in iptables ip6tables; do
  command -v "$ipt" >/dev/null || { ok=0; break; }
  "$ipt" -w -F OUTPUT 2>/dev/null || { ok=0; break; }
  # 回环里的 VNC（5900）和远程画面转发（6080）不给 Bot 连：VNC 只有 8 位密码，连上就能看屏幕、绕过审批操作浏览器
  # 服务端从容器外连 6080 是入站，不受 OUTPUT 影响
  "$ipt" -w -A OUTPUT -o lo -p tcp --dport 5900 -m owner --uid-owner "$BOT_UIDS" -j REJECT || ok=0
  "$ipt" -w -A OUTPUT -o lo -p tcp --dport 6080 -m owner --uid-owner "$BOT_UIDS" -j REJECT || ok=0
  "$ipt" -w -A OUTPUT -o lo -j ACCEPT || ok=0
  "$ipt" -w -A OUTPUT -m owner --uid-owner "$BOT_UIDS" -j REJECT || ok=0
done
if [ "$ok" = 1 ]; then
  export EGRESS_ENFORCED=1
else
  echo "[entry] 无法设置 iptables（缺少 NET_ADMIN？），Bot 的网络出口不强制" >&2
  iptables -w -F OUTPUT 2>/dev/null; ip6tables -w -F OUTPUT 2>/dev/null
  export EGRESS_ENFORCED=0
fi
# 降权：之后的进程（包括经 sudo 调用的 run-as）都拿不到 NET_ADMIN，没人能改回这些规则
exec setpriv --reuid=pwuser --regid=pwuser --init-groups --bounding-set=-net_admin --inh-caps=-all \
  env HOME=/home/pwuser USER=pwuser /opt/openbot/start.sh
