#!/bin/sh
# 通过飞书 API 发送本地文件。POSIX sh（busybox ash）兼容。
# 用法见 SKILL.md；帮助：send-file.sh --help
set -eu

FS_BASE="https://open.feishu.cn/open-apis"
ENV_FEISHU="${ENV_FEISHU:-/root/.config/agentConfig/feishu.env}"
TMP_DIR="${TMPDIR:-/tmp/opencode}"
DEFAULT_RECEIVER="${FEISHU_DEFAULT_RECEIVER:-ou_876aae79dd601923ba73d825d5e1d155}"
MAX_BYTES=31457280

TO=""
TO_TYPE="open_id"
FILE_TYPE_OVERRIDE=""
DRY_RUN=0
FILES=""

die() { echo "错误: $*" >&2; exit 1; }
log() { echo "· $*" >&2; }

usage() {
  cat <<'EOF'
用法:
  send-file.sh [选项] <文件>...

选项:
  --file PATH          要发送的文件（也可直接作为位置参数，可多个）
  --to ID              接收人 open_id / 群 chat_id（默认 FEISHU_DEFAULT_RECEIVER）
  --to-type TYPE       open_id | chat_id | email | union_id，默认 open_id
  --file-type TYPE     强制 file_type（opus|mp4|pdf|doc|xls|ppt|stream），默认按扩展名推断
  --dry-run            只校验并打印计划，不发起网络请求
  -h, --help           显示帮助

示例:
  send-file.sh /workspace/report.pdf
  send-file.sh --to oc_xxxxxxxx --to-type chat_id /workspace/a.zip /workspace/b.xlsx
EOF
}

add_file() {
  if [ -n "$FILES" ]; then FILES="$FILES
$1"; else FILES="$1"; fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --file)      [ $# -ge 2 ] || die "--file 缺少路径"; add_file "$2"; shift 2 ;;
    --to)        [ $# -ge 2 ] || die "--to 缺少 ID"; TO="$2"; shift 2 ;;
    --to-type)   [ $# -ge 2 ] || die "--to-type 缺少类型"; TO_TYPE="$2"; shift 2 ;;
    --file-type) [ $# -ge 2 ] || die "--file-type 缺少类型"; FILE_TYPE_OVERRIDE="$2"; shift 2 ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    --)          shift; while [ $# -gt 0 ]; do add_file "$1"; shift; done ;;
    -*)          die "未知参数: $1（用 --help 查看用法）" ;;
    *)           add_file "$1"; shift ;;
  esac
done

[ -n "$FILES" ] || { usage >&2; die "至少需要一个文件"; }
RECEIVER="${TO:-$DEFAULT_RECEIVER}"

case "$TO_TYPE" in
  open_id|chat_id|email|union_id) ;;
  *) die "不支持的 --to-type: $TO_TYPE" ;;
esac

infer_type() {
  case "$1" in
    *.[Pp][Dd][Ff])                          echo pdf ;;
    *.[Dd][Oo][Cc]|*.[Dd][Oo][Cc][Xx])       echo doc ;;
    *.[Xx][Ll][Ss]|*.[Xx][Ll][Ss][Xx]|*.[Cc][Ss][Vv]) echo xls ;;
    *.[Pp][Pp][Tt]|*.[Pp][Pp][Tt][Xx])       echo ppt ;;
    *.[Mm][Pp]4)                             echo mp4 ;;
    *.[Oo][Pp][Uu][Ss]|*.[Oo][Gg][Gg])       echo opus ;;
    *)                                       echo stream ;;
  esac
}

# ---------- 1. 校验 ----------
printf '%s\n' "$FILES" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  [ -f "$f" ] || die "文件不存在: $f"
  [ -s "$f" ] || die "文件为空: $f"
  sz=$(wc -c < "$f" | tr -d ' ')
  [ "$sz" -le "$MAX_BYTES" ] || die "文件超过 30MB 上限: $f（$sz 字节）"
done

# ---------- 2. dry-run ----------
if [ "$DRY_RUN" = 1 ]; then
  echo "计划发送（未发起网络请求）"
  echo "  接收: $RECEIVER ($TO_TYPE)"
  printf '%s\n' "$FILES" | while IFS= read -r f; do
    [ -n "$f" ] || continue
    ft="${FILE_TYPE_OVERRIDE:-$(infer_type "$f")}"
    abs="$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"
    echo "  文件: $abs  大小=$(wc -c < "$f" | tr -d ' ')  file_type=$ft  file_name=$(basename "$f")"
  done
  exit 0
fi

mkdir -p "$TMP_DIR"

# ---------- 3. tenant_access_token ----------
[ -f "$ENV_FEISHU" ] || die "缺少 $ENV_FEISHU（需要 FEISHU_APP_ID / FEISHU_APP_SECRET）"
set -a; . "$ENV_FEISHU"; set +a
if [ -z "${FEISHU_APP_ID:-}" ] || [ -z "${FEISHU_APP_SECRET:-}" ]; then die "飞书应用凭证不完整"; fi

TOKEN=$(curl -sS -X POST "$FS_BASE/auth/v3/tenant_access_token/internal" \
  -H "Content-Type: application/json" \
  -d "{\"app_id\":\"$FEISHU_APP_ID\",\"app_secret\":\"$FEISHU_APP_SECRET\"}" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);if(j.code!==0){console.error("取 token 失败: "+j.code+" "+j.msg);process.exit(1)}process.stdout.write(j.tenant_access_token)}catch(e){console.error("解析 token 响应失败");process.exit(1)}})') \
  || die "获取 tenant_access_token 失败"
log "已获取飞书 token"

# ---------- 4. 上传 + 发送 ----------
printf '%s\n' "$FILES" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  FT="${FILE_TYPE_OVERRIDE:-$(infer_type "$f")}"
  FN=$(basename "$f")

  UP="$TMP_DIR/fs_upload.$$.json"
  code=$(curl -sS -o "$UP" -w '%{http_code}' -X POST "$FS_BASE/im/v1/files" \
    -H "Authorization: Bearer $TOKEN" \
    -F "file_type=$FT" -F "file_name=$FN" -F "file=@$f") \
    || { rm -f "$UP"; die "上传失败（网络错误）: $f"; }
  FILE_KEY=$(node -e '
    const fs=require("fs");
    let j; try { j=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); }
    catch(e) { console.error("上传响应不是合法 JSON"); process.exit(1); }
    if(j.code!==0){ console.error("上传失败: code="+j.code+" msg="+j.msg); process.exit(1); }
    process.stdout.write(j.data.file_key);
  ' "$UP") || { rm -f "$UP"; die "上传文件到飞书失败(HTTP $code): $f"; }
  rm -f "$UP"
  log "已上传 $FN（$FT）→ $FILE_KEY"

  BODY="$TMP_DIR/fs_send.$$.json"
  node -e '
    const [recv, key, out] = process.argv.slice(1);
    require("fs").writeFileSync(out, JSON.stringify({
      receive_id: recv, msg_type: "file",
      content: JSON.stringify({ file_key: key })
    }));
  ' "$RECEIVER" "$FILE_KEY" "$BODY"

  RESULT=$(curl -sS -X POST "$FS_BASE/im/v1/messages?receive_id_type=$TO_TYPE" \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d @"$BODY") \
    || { rm -f "$BODY"; die "发送请求失败: $f"; }
  rm -f "$BODY"

  printf '%s' "$RESULT" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      let j; try { j=JSON.parse(s); } catch(e) { console.error("发送响应不是合法 JSON: "+s.slice(0,300)); process.exit(1); }
      if(j.code!==0){ console.error("发送失败: code="+j.code+" msg="+j.msg); process.exit(1); }
      console.error("已发送 file="+process.argv[1]+" message_id="+j.data.message_id+" chat_id="+(j.data.chat_id||"-"));
    })' "$FN" || die "发送飞书文件消息失败: $f"
done

echo
echo "完成（接收: $RECEIVER / $TO_TYPE）"
