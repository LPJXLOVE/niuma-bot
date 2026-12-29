# Niuma Bot 执行环境（云电脑）：Ubuntu + Node + 有画面的 Chromium + 远程画面（VNC over WebSocket）
FROM mcr.microsoft.com/playwright:v1.64.1-noble

RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl wget jq ripgrep python3 python3-pip python3-venv unzip zip ca-certificates \
      iptables xvfb x11vnc websockify fluxbox x11-xserver-utils xauth xclip sudo ffmpeg fonts-noto-cjk fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/openbot
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY daemon.mjs browser-dom.mjs browser-lifecycle.mjs browser-page.mjs browser-run.mjs browser-spaces.mjs egress-proxy.mjs fs-ops.mjs fs-helper.mjs start.sh entry.sh start.html ./
COPY run-as /opt/openbot/run-as
COPY --chown=pwuser:pwuser fluxbox-init /home/pwuser/.fluxbox/init
COPY --chown=pwuser:pwuser fluxbox-apps /home/pwuser/.fluxbox/apps
RUN chmod +x start.sh entry.sh && chown root:root /opt/openbot/run-as && chmod 0755 /opt/openbot/run-as

# Bot 之间的隔离：共享组 bots（gid 2000）；守护进程（pwuser）只能通过 sudo 调用 run-as，以某个 Bot 的 uid 执行命令。
# Bot 自己（uid 20000+）没有 sudo 权限。
RUN groupadd -g 2000 bots && usermod -aG bots pwuser \
 && printf 'Defaults:pwuser !use_pty\nDefaults:pwuser !requiretty\npwuser ALL=(root) NOPASSWD: /opt/openbot/run-as\n' > /etc/sudoers.d/openbot \
 && chmod 0440 /etc/sudoers.d/openbot

RUN mkdir -p /workspace && chown pwuser:bots /workspace && chmod 2775 /workspace
ENV WORKSPACE=/workspace PORT=7070 DISPLAY=:99 SCREEN_SIZE=1280x800x24 HEADED=1 ISOLATE=1
WORKDIR /workspace
# 7070: 守护进程 API；6080: 远程画面（WebSocket）
EXPOSE 7070 6080
# 入口以 root 启动：只用来给 Bot 的 uid 装上网络出口规则（iptables），随即降成 pwuser（见 entry.sh）
CMD ["/opt/openbot/entry.sh"]
