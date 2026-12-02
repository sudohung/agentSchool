#!/usr/bin/env bash
# 把 X 构建产物打成 agentBot 可安装的 tgz。
# 用法：
#   ./scripts/prepare-x-package.sh
#   X_DIR=/path/to/x ./scripts/prepare-x-package.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
X_DIR="${X_DIR:-$ROOT/../x}"
VENDOR="$ROOT/vendor"

if [ ! -f "$X_DIR/package.json" ]; then
    echo "❌ 找不到 X 项目：$X_DIR（可用 X_DIR 指定）" >&2
    exit 1
fi

mkdir -p "$VENDOR"

echo ">>> 构建 X（$X_DIR）"
(cd "$X_DIR" && npm run build)

echo ">>> 打包 X"
rm -f "$VENDOR"/x-agent-net-*.tgz
PKG_NAME="$(cd "$X_DIR" && npm pack --pack-destination "$VENDOR" | tail -n 1)"
if [ -z "$PKG_NAME" ]; then
    echo "❌ npm pack 未返回包名" >&2
    exit 1
fi

rm -f "$VENDOR/x-agent-net.tgz"
mv "$VENDOR/$PKG_NAME" "$VENDOR/x-agent-net.tgz"

echo "✅ 已生成 $VENDOR/x-agent-net.tgz"
ls -lh "$VENDOR/x-agent-net.tgz"
