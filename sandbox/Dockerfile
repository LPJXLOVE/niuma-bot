# OpenBot 执行环境：Ubuntu + Node + Chromium + 常用命令行工具
FROM mcr.microsoft.com/playwright:v1.64.1-noble

RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl wget jq ripgrep python3 python3-pip python3-venv unzip zip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/openbot
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY daemon.mjs ./

# 以非 root 用户运行（镜像自带 pwuser）
RUN mkdir -p /workspace && chown pwuser:pwuser /workspace
USER pwuser
ENV WORKSPACE=/workspace PORT=7070 NODE_PATH=/opt/openbot/node_modules
WORKDIR /workspace
EXPOSE 7070
CMD ["node", "/opt/openbot/daemon.mjs"]
