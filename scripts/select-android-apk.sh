#!/usr/bin/env bash
# 从 APK 输出目录选出唯一的目标变体包，供 CI 验签与上传共用。
# 缺包、多候选或不满足声明的 ABI/核心库时中止，禁止退回「随便一个 APK」。
set -euo pipefail

usage() {
  cat <<'EOF'
用法: select-android-apk.sh --dir <apk输出根目录> [--variant universal] [--require-abi abi1,abi2] [--require-lib libname.so] [--print-sha]
  --dir           Gradle 输出根，例如 .../outputs/apk
  --variant       目标变体目录名片段，默认 universal（相对路径须含 /<variant>/）
  --require-abi   逗号分隔的 ABI，包内 lib/<abi>/ 须有 .so；默认 arm64-v8a,armeabi-v7a
  --require-lib   可选，要求每个声明 ABI 下存在指定的精确 .so 文件名（如 libdeskalarm_lib.so）
  --print-sha     选出后额外打印 SHA256=<hex>
EOF
  exit 2
}

DIR=""
VARIANT="universal"
REQUIRE_ABI="arm64-v8a,armeabi-v7a"
REQUIRE_LIB=""
PRINT_SHA=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -ge 2 ] || { echo "参数 $1 缺少值" >&2; usage; }; DIR="$2"; shift 2 ;;
    --variant) [ $# -ge 2 ] || { echo "参数 $1 缺少值" >&2; usage; }; VARIANT="$2"; shift 2 ;;
    --require-abi) [ $# -ge 2 ] || { echo "参数 $1 缺少值" >&2; usage; }; REQUIRE_ABI="$2"; shift 2 ;;
    --require-lib) [ $# -ge 2 ] || { echo "参数 $1 缺少值" >&2; usage; }; REQUIRE_LIB="$2"; shift 2 ;;
    --print-sha) PRINT_SHA=1; shift ;;
    -h|--help) usage ;;
    *) echo "未知参数: $1" >&2; usage ;;
  esac
done

[ -n "$DIR" ] || { echo "缺少 --dir" >&2; usage; }
[ -d "$DIR" ] || { echo "目录不存在: $DIR" >&2; exit 1; }
[ -n "$VARIANT" ] || { echo "variant 不能为空" >&2; exit 1; }

DIR_CLEAN="${DIR%/}"
CANDIDATES=()
while IFS= read -r apk; do
  [ -n "$apk" ] || continue
  rel="/${apk#"$DIR_CLEAN"/}"
  rel_lower="$(printf '%s' "$rel" | tr '[:upper:]' '[:lower:]')"
  var_lower="$(printf '%s' "$VARIANT" | tr '[:upper:]' '[:lower:]')"
  case "$rel_lower" in
    *"/${var_lower}/"*) CANDIDATES+=("$apk") ;;
  esac
done < <(
  find "$DIR_CLEAN" -type f -iname '*.apk' ! -iname '*unsigned*' -print | LC_ALL=C sort || true
)

if [ "${#CANDIDATES[@]}" -eq 0 ]; then
  echo "未找到变体 '${VARIANT}' 的 APK（目录: $DIR）。禁止退回其它架构包。" >&2
  exit 1
fi

if [ "${#CANDIDATES[@]}" -gt 1 ]; then
  echo "变体 '${VARIANT}' 找到多个候选，发布中止：" >&2
  printf '  %s\n' "${CANDIDATES[@]}" >&2
  exit 1
fi

APK="${CANDIDATES[0]}"
REL_APK="/${APK#"$DIR_CLEAN"/}"
REL_LOWER="$(printf '%s' "$REL_APK" | tr '[:upper:]' '[:lower:]')"
case "$REL_LOWER" in
  */debug/*|*-debug*.apk|*_debug*.apk)
    echo "产物是 debug 签名，不能发版: $APK" >&2
    exit 1
    ;;
esac

# 用 zip 列表核对声明的 ABI 与可选核心库，避免把单架构或漏编 Rust 主库的包当成通用包上传。
if [ -n "$REQUIRE_ABI" ]; then
  if ! command -v unzip >/dev/null 2>&1; then
    echo "需要 unzip 才能核对 APK 内 ABI" >&2
    exit 1
  fi
  USE_Z1=1
  LIST="$(unzip -Z1 "$APK" 2>/dev/null || true)"
  if [ -z "$LIST" ]; then
    USE_Z1=0
    LIST="$(unzip -l "$APK")"
  fi
  IFS=',' read -ra ABIS <<< "$REQUIRE_ABI"
  for abi in "${ABIS[@]}"; do
    abi="$(printf '%s' "$abi" | tr -d '[:space:]')"
    [ -n "$abi" ] || continue
    if [ -n "$REQUIRE_LIB" ]; then
      if [ "$USE_Z1" = "1" ]; then
        PAT="^lib/${abi}/${REQUIRE_LIB}$"
      else
        PAT="[[:space:]]lib/${abi}/${REQUIRE_LIB}$"
      fi
      if ! printf '%s\n' "$LIST" | grep -Eq "$PAT"; then
        echo "APK 缺少声明的 ABI '${abi}' 核心库 '${REQUIRE_LIB}': $APK" >&2
        exit 1
      fi
    else
      if [ "$USE_Z1" = "1" ]; then
        PAT="^lib/${abi}/[^/]+\.so$"
      else
        PAT="[[:space:]]lib/${abi}/[^/]+\.so$"
      fi
      if ! printf '%s\n' "$LIST" | grep -Eq "$PAT"; then
        echo "APK 缺少声明的 ABI '${abi}'（或该 ABI 下无 .so）: $APK" >&2
        exit 1
      fi
    fi
  done
fi

printf '%s\n' "$APK"
if [ "$PRINT_SHA" = "1" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    echo "SHA256=$(sha256sum "$APK" | awk '{print $1}')"
  else
    echo "SHA256=$(shasum -a 256 "$APK" | awk '{print $1}')"
  fi
fi
