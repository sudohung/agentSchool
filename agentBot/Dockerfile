# 基础镜像用 node:24-alpine（本机已缓存；Docker Hub 直连超时，且项目 engines 要求 >=18）
FROM node:24-alpine

WORKDIR /app

# 先装依赖（利用镜像层缓存）
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# 可选：安装 X peer 运行时（由 scripts/prepare-x-package.sh 生成）
COPY vendor ./vendor
RUN if [ -f vendor/x-agent-net.tgz ]; then \
      npm install --no-save --omit=dev --no-audit --no-fund ./vendor/x-agent-net.tgz; \
    else \
      echo "vendor/x-agent-net.tgz 不存在，跳过 X peer 运行时"; \
    fi

# 拷贝源码、脚本与默认配置
COPY src ./src
COPY scripts ./scripts
COPY config ./config

ENV NODE_ENV=production
EXPOSE 8081 8083 8790

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8081/api/config > /dev/null 2>&1 || exit 1

CMD ["node", "src/index.js"]
