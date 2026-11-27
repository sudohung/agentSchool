#!/usr/bin/env bash
# 基于 opencodespace-opencode-for-java 镜像，为一个项目创建独立的 opencode 容器
# 用法: provision.sh <project-name> <git-url> <port> [host-base-dir] [compose-dir] [image] [mem-limit] [cpus]
# 示例限流: provision.sh myproj <git-url> 4110 "" "" "" 800m 1
set -euo pipefail

if [[ $# -lt 3 ]]; then
  echo "用法: $0 <project-name> <git-url> <port> [host-base-dir] [compose-dir] [image] [mem-limit] [cpus]" >&2
  exit 1
fi

PROJECT="$1"
GIT_URL="$2"
PORT="$3"
BASE_DIR="${4:-/root/bizWorkspace}"
COMPOSE_DIR="${5:-/root/workspace/agentHarness/opencodeSpace}"

CONTAINER="opencode-${PROJECT}"
HOST_DIR="${BASE_DIR}/${PROJECT}"
COMPOSE_FILE="${COMPOSE_DIR}/docker-compose.${PROJECT}.yml"
AGENTS_DIR="${COMPOSE_DIR}/${PROJECT}"
IMAGE="${6:-opencodespace-opencode-for-java:2.2.6}"
MEM_LIMIT="${7:-}"
CPUS="${8:-}"

# 资源限制行（未指定时为空，保持不限流）
RESOURCES=""
if [[ -n "${MEM_LIMIT}" ]]; then
  RESOURCES+=$'\n'"    mem_limit: ${MEM_LIMIT}"$'\n'"    memswap_limit: ${MEM_LIMIT}"
fi
if [[ -n "${CPUS}" ]]; then
  RESOURCES+=$'\n'"    cpus: ${CPUS}"
fi

# 1. 端口占用检查
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${PORT}$"; then
  echo "错误: 端口 ${PORT} 已被占用" >&2
  exit 1
fi

# 2. 克隆代码（已存在则跳过）
if [[ ! -d "${HOST_DIR}" ]]; then
  mkdir -p "${HOST_DIR}"
  git clone "${GIT_URL}" "${HOST_DIR}"
elif [[ -n "$(ls -A "${HOST_DIR}" 2>/dev/null)" ]]; then
  echo "警告: ${HOST_DIR} 已存在且非空，跳过克隆"
fi

# 3. 生成容器专用 AGENTS.md（已存在则不覆盖）
mkdir -p "${AGENTS_DIR}"
if [[ ! -f "${AGENTS_DIR}/AGENTS.md" ]]; then
  sed -e "s|{{PROJECT_NAME}}|${PROJECT}|g" \
      -e "s|{{GIT_URL}}|${GIT_URL}|g" \
      -e "s|{{PORT}}|${PORT}|g" \
      -e "s|{{HOST_DIR}}|${HOST_DIR}|g" \
      "$(dirname "$0")/../assets/AGENTS.template.md" > "${AGENTS_DIR}/AGENTS.md"
fi

# 4. 生成 compose 文件（已存在则不覆盖）
if [[ ! -f "${COMPOSE_FILE}" ]]; then
  sed -e "s|{{PROJECT}}|${PROJECT}|g" \
      -e "s|{{CONTAINER}}|${CONTAINER}|g" \
      -e "s|{{PORT}}|${PORT}|g" \
      -e "s|{{HOST_DIR}}|${HOST_DIR}|g" \
      -e "s|{{IMAGE}}|${IMAGE}|g" \
      -e "s|{{RESOURCES}}|${RESOURCES}|g" \
      "$(dirname "$0")/../assets/docker-compose.template.yml" > "${COMPOSE_FILE}"
fi

# 5. 启动容器
docker compose -f "${COMPOSE_FILE}" up -d --force-recreate

# 6. 验证
sleep 3
STATUS=$(docker ps --filter "name=${CONTAINER}" --format '{{.Status}}')
HTTP=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${PORT}/" || true)
echo "----"
echo "容器: ${CONTAINER} (${STATUS})"
echo "端口: ${PORT} -> HTTP ${HTTP}"
docker exec "${CONTAINER}" sh -c 'command -v git curl python3 ssh >/dev/null 2>&1; echo "工具检查: git/curl/python3/ssh $(ls /root/.config/opencode/AGENTS.md >/dev/null 2>&1 && echo ok || echo missing-AGENTS)"'
echo "opencode 版本: $(docker exec "${CONTAINER}" opencode --version 2>&1 | tail -1)"
docker exec "${CONTAINER}" sh -c "cd /root/workspace && git remote -v | head -1"
