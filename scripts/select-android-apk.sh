#!/usr/bin/env bash
# 从 APK 输出目录选出唯一的目标变体包，供 CI 验签与上传共用。
# 缺包、多候选或不满足声明的 ABI 时中止，禁止退回「随便一个 APK」。
set -euo pipefail

usage() {
  cat <<'EOF'
用法: select-android-apk.sh --dir <apk输出根目录> [--variant universal] [--require-abi abi1,abi2] [--print-sha]
  --dir           Gradle 输出根，例如 .../outputs/apk
  --variant       目标变体目录名片段，默认 universal（路径须含 /<variant>/）
  --require-abi   逗号分隔的 ABI，包内 lib/<abi>/ 须有 .so；默认 arm64-v8a,armeabi-v7a
  --print-sha     选出后额外打印 SHA256=<hex>
EOF
  exit 2
}

DIR=""
VARIANT="universal"
REQUIRE_ABI="arm64-v8a,armeabi-v7a"
PRINT_SHA=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --variant) VARIANT="${2:-}"; shift 2 ;;
    --require-abi) REQUIRE_ABI="${2:-}"; shift 2 ;;
    --print-sha) PRINT_SHA=1; shift ;;
    -h|--help) usage ;;
    *) echo "未知参数: $1" >&2; usage ;;
  esac
done

[ -n "$DIR" ] || { echo "缺少 --dir" >&2; usage; }
[ -d "$DIR" ] || { echo "目录不存在: $DIR" >&2; exit 1; }
[ -n "$VARIANT" ] || { echo "variant 不能为空" >&2; exit 1; }

mapfile -t CANDIDATES < <(
  find "$DIR" -type f -name '*.apk' ! -name '*unsigned*' -print \
    | grep -i "/${VARIANT}/" \
    | LC_ALL=C sort \
    || true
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
case "$APK" in
  *debug*) echo "产物是 debug 签名，不能发版: $APK" >&2; exit 1 ;;
esac

# 用 zip 列表核对声明的 ABI，避免把单架构包当成通用包上传。
if [ -n "$REQUIRE_ABI" ]; then
  if ! command -v unzip >/dev/null 2>&1; then
    echo "需要 unzip 才能核对 APK 内 ABI" >&2
    exit 1
  fi
  LIST="$(unzip -Z1 "$APK" 2>/dev/null || true)"
  if [ -z "$LIST" ]; then
    LIST="$(unzip -l "$APK")"
  fi
  IFS=',' read -ra ABIS <<< "$REQUIRE_ABI"
  for abi in "${ABIS[@]}"; do
    abi="$(printf '%s' "$abi" | tr -d '[:space:]')"
    [ -n "$abi" ] || continue
    if ! printf '%s\n' "$LIST" | grep -q "lib/${abi}/.*\.so"; then
      echo "APK 缺少声明的 ABI '${abi}'（或该 ABI 下无 .so）: $APK" >&2
      exit 1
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
