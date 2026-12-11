#!/usr/bin/env bash
# agentBot + 内嵌 X Core 的一键部署脚本。
# 会先构建并打包 X，再构建镜像并启动 peer 端口。
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
    echo "❌ 缺少 .env 文件，请先: cp .env.example .env 并填写飞书凭证"
    exit 1
fi

echo ">>> 准备 X peer 运行时..."
./scripts/prepare-x-package.sh

echo ">>> 构建镜像..."
docker compose build

echo ">>> 停止旧容器（如有）..."
docker compose down

echo ">>> 启动服务（X_PEER_ENABLED=1）..."
X_PEER_ENABLED=1 docker compose up -d

echo ">>> 部署完成"
echo "    配置管理页: http://<host>:8081"
echo "    MCP:        http://<host>:8083/mcp"
echo "    X peer:     outbound client（不监听端口）"
echo "    查看日志:   docker logs -f agent-bot"
echo
echo "提示：还需在 agentBot 的 config/x/peers.json 登记对端 X 公钥，"
echo "     并在 X-A 的 peers.json 登记 agentBot 公钥。详见 docs/X_PEER.md。"
