# OpenBot 执行环境（云电脑）：Ubuntu + Node + 有画面的 Chromium + 远程画面（VNC over WebSocket）
FROM mcr.microsoft.com/playwright:v1.64.1-noble

RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl wget jq ripgrep python3 python3-pip python3-venv unzip zip ca-certificates \
      xvfb x11vnc websockify fluxbox x11-xserver-utils fonts-noto-cjk fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/openbot
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY daemon.mjs start.sh start.html ./
COPY --chown=pwuser:pwuser fluxbox-init /home/pwuser/.fluxbox/init
COPY --chown=pwuser:pwuser fluxbox-apps /home/pwuser/.fluxbox/apps
RUN chmod +x start.sh

# 以非 root 用户运行（镜像自带 pwuser）
RUN mkdir -p /workspace && chown pwuser:pwuser /workspace
USER pwuser
ENV WORKSPACE=/workspace PORT=7070 DISPLAY=:99 SCREEN_SIZE=1280x860x24 HEADED=1
WORKDIR /workspace
# 7070: 守护进程 API；6080: 远程画面（WebSocket）
EXPOSE 7070 6080
CMD ["/opt/openbot/start.sh"]
