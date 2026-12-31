#!/usr/bin/env bash
# 启动「真正会进安装包」的那份后端二进制，验证端口就绪与 /api/app-info，然后收尾。
#
# 为什么单独成脚本：Git Bash 里的 `$!` 不是 Windows PID——把 bash PID 交给 taskkill 会被直接
# 吞掉（错误重定向到 /dev/null 并 `|| true`），末尾无时限的 wait 就会一直挂着。第 78 次 Windows
# 构建就是卡在这里。Windows 走 smoke-backend.ps1（Start-Process -PassThru 拿原生 PID + 进程树
# + Stop-Process）；本脚本只负责 macOS / Linux：沿用 kill，但就绪与收尾各自有等待上限，清理失败
# 一律非零退出并打印 PID / 进程状态 / 日志。
#
# 目录安全：本次运行自己建一个 mktemp -d 根目录（数据 + 日志都在里面），退出时只删自己建的。
# NOVAI_SMOKE_DATA_DIR 是可选的「父目录」：它本身永远不删；要求存在（不存在会创建）、可写且为空，
# 然后在它下面 mktemp -d 一个 smoke-XXXXXXXX 子目录当数据目录，收尾只删这个子目录。父目录非空
# 直接失败——以前这里是 rm -rf 调用者目录，会连人家放进去的文件一起删掉（审查复现过）。
#
# 注意：所有变量引用都写成 ${var}。macOS 自带的 bash 3.2 会把紧跟在 `$var` 后面的中文标点（UTF-8
# 首字节）当成变量名的一部分，报 "unbound variable" 并直接退出（本机实测踩到）。
#
# 用法：bash .github/scripts/smoke-backend.sh /abs/path/to/backend/Shotpad
#   NOVAI_SMOKE_PORT           探测端口（默认 3099）
#   NOVAI_SMOKE_DATA_DIR       可选父目录：必须存在且为空，数据落在其下新建的子目录（默认不用）
#   NOVAI_SMOKE_READY_TIMEOUT  等接口 200 的秒数（默认 180）
#   NOVAI_SMOKE_STOP_TIMEOUT   收尾每一步（TERM / KILL）的等待秒数（默认 15）
set -uo pipefail

bin_arg="${1:-}"
port="${NOVAI_SMOKE_PORT:-3099}"
ready_timeout="${NOVAI_SMOKE_READY_TIMEOUT:-180}"
stop_timeout="${NOVAI_SMOKE_STOP_TIMEOUT:-15}"
caller_dir="${NOVAI_SMOKE_DATA_DIR:-}"
tmp="${RUNNER_TEMP:-/tmp}"
backend_pid=""
run_root=""
own_data_dir=""
log_dir=""
log=""
errlog=""
cleaned=0
logs_dumped=0

log_line() { echo "${1}"; }
die() { echo "::error::${1}"; exit 1; }

# 相对路径先转绝对：脚本后面会 cd 到后端目录，收尾时再用相对路径就会指到另一个目录。
abs_path() {
    case "${1}" in
        /*) printf '%s\n' "${1}" ;;
        *) printf '%s\n' "$(pwd)/${1}" ;;
    esac
}

# 只删本次运行自己创建的东西：调用者给的目录本身永远不动。
remove_own_dirs() {
    [ -n "${own_data_dir}" ] && [ -d "${own_data_dir}" ] && rm -rf "${own_data_dir}" 2>/dev/null
    [ -n "${run_root}" ] && [ -d "${run_root}" ] && rm -rf "${run_root}" 2>/dev/null
    return 0
}

dump_logs() {
    [ "${logs_dumped}" = "1" ] && return 0
    logs_dumped=1
    [ -n "${log}" ] || return 0
    echo "--- 日志 ${log}（末尾 60 行）---"
    tail -n 60 "${log}" 2>/dev/null || true
    echo "--- 日志 ${errlog}（末尾 20 行）---"
    tail -n 20 "${errlog}" 2>/dev/null || true
}

# 僵尸进程（已死未回收）不算活着：否则 bash 还没 wait 时 kill -0 仍成功，会误判「清理失败」。
process_alive() {
    local pid="${1}" stat
    [ -n "${pid}" ] || return 1
    kill -0 "${pid}" 2>/dev/null || return 1
    stat="$(ps -o stat= -p "${pid}" 2>/dev/null | tr -d '[:space:]')"
    [ -n "${stat}" ] || return 1
    case "${stat}" in
        Z*) return 1 ;;
    esac
    return 0
}

cleanup() {
    local waited kind
    [ -n "${backend_pid}" ] || { cleaned=1; return 0; }
    if ! process_alive "${backend_pid}"; then
        wait "${backend_pid}" 2>/dev/null || true
        log_line "后端已退出（PID ${backend_pid}）"
        cleaned=1
        return 0
    fi
    for kind in TERM KILL; do
        log_line "收尾：kill -${kind} ${backend_pid}"
        kill "-${kind}" "${backend_pid}" 2>/dev/null || true
        waited=0
        while [ "${waited}" -lt "${stop_timeout}" ]; do
            process_alive "${backend_pid}" || break
            sleep 1
            waited=$((waited + 1))
        done
        if ! process_alive "${backend_pid}"; then
            wait "${backend_pid}" 2>/dev/null || true
            log_line "后端进程已退出（PID ${backend_pid}，kill -${kind} 后等待 ${waited}s）"
            cleaned=1
            return 0
        fi
    done
    echo "::error::后端进程在 ${stop_timeout}s×2 内没退出（PID ${backend_pid}），清理失败"
    ps -o pid,ppid,stat,etime,command -p "${backend_pid}" 2>/dev/null || true
    dump_logs
    cleaned=1
    return 1
}

on_exit() {
    local status=$?
    if [ "${cleaned}" = 0 ]; then
        if ! cleanup; then status=1; fi
    fi
    if [ "${status}" != 0 ]; then dump_logs; fi
    remove_own_dirs
    exit "${status}"
}
trap on_exit EXIT

# 环境变量里的目录都先落成绝对路径（包括调用者给的父目录），后面 cd 不会影响收尾指向。
tmp="$(abs_path "${tmp}")"
if [ -n "${caller_dir}" ]; then
    caller_dir="$(abs_path "${caller_dir}")"
fi
if [ -n "${bin_arg}" ]; then
    bin_arg="$(abs_path "${bin_arg}")"
fi

[ -n "${bin_arg}" ] || die "缺少参数：后端二进制路径"
[ -f "${bin_arg}" ] || die "后端二进制不存在：${bin_arg}"
[ -x "${bin_arg}" ] || chmod +x "${bin_arg}" 2>/dev/null || true
[ -x "${bin_arg}" ] || die "后端二进制不可执行：${bin_arg}"
backend_dir="$(cd "$(dirname "${bin_arg}")" && pwd)" || die "进不去后端目录：${bin_arg}"
bin="${backend_dir}/$(basename "${bin_arg}")"

# 每次运行自己的根目录：数据与日志都在里面，退出时整体删掉。
run_root="$(mktemp -d "${tmp}/novai-smoke.XXXXXXXXXX")" || die "建不了临时目录：${tmp}"
log_dir="${run_root}/logs"
mkdir -p "${log_dir}" || die "建不了日志目录：${log_dir}"
log="${log_dir}/backend_smoke.log"
errlog="${log_dir}/backend_smoke.err.log"
: > "${log}"
: > "${errlog}"
data_dir="${run_root}/data"
mkdir -p "${data_dir}" || die "建不了临时数据目录：${data_dir}"

if [ -n "${caller_dir}" ]; then
    if [ -e "${caller_dir}" ] && [ ! -d "${caller_dir}" ]; then
        die "NOVAI_SMOKE_DATA_DIR 不是目录：${caller_dir}"
    fi
    if [ ! -d "${caller_dir}" ]; then
        mkdir -p "${caller_dir}" || die "建不了 NOVAI_SMOKE_DATA_DIR：${caller_dir}"
    fi
    if [ -n "$(ls -A "${caller_dir}" 2>/dev/null)" ]; then
        die "NOVAI_SMOKE_DATA_DIR 非空，拒绝启动（不会删除里面的东西）：${caller_dir}"
    fi
    [ -w "${caller_dir}" ] || die "NOVAI_SMOKE_DATA_DIR 不可写：${caller_dir}"
    own_data_dir="$(mktemp -d "${caller_dir}/smoke-XXXXXXXX")" || die "建不了 NOVAI_SMOKE_DATA_DIR 下的临时子目录：${caller_dir}"
    data_dir="${own_data_dir}"
    log_line "数据目录：${data_dir}（父目录 ${caller_dir} 不动，只删本次新建的子目录）"
else
    log_line "数据目录：${data_dir}（本次运行自己的临时目录）"
fi
log_line "日志目录：${log_dir}（退出时清理）"

cd "${backend_dir}" || die "进不去后端目录：${backend_dir}"
PYTHONIOENCODING=utf-8 PYTHONUTF8=1 NOVAI_DATA_DIR="${data_dir}" NOVAI_PORT="${port}" \
    "${bin}" --port "${port}" > "${log}" 2> "${errlog}" &
backend_pid=$!
[ -n "${backend_pid}" ] || die "后端没启动起来（没有拿到 PID）"
log_line "后端已启动：PID ${backend_pid}，端口 ${port}"

ok=0
deadline=$(( $(date +%s) + ready_timeout ))
while [ "$(date +%s)" -lt "${deadline}" ]; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/api/app-info" || true)"
    if [ "${code}" = "200" ]; then
        ok=1
        break
    fi
    if ! process_alive "${backend_pid}"; then
        echo "::error::后端进程提前退出（PID ${backend_pid}）"
        break
    fi
    sleep 3
done

if [ "${ok}" != "1" ]; then
    echo "::error::后端二进制启动失败（smoke test：${ready_timeout}s 内 /api/app-info 没有 200）"
    dump_logs
    cleanup || true
    exit 1
fi

log_line "backend smoke test OK（/api/app-info 200）"
curl -s --max-time 5 "http://127.0.0.1:${port}/api/app-info" | head -c 300 || true
echo
cleanup || exit 1
log_line "smoke test 通过：接口 200，后端进程已清理（PID ${backend_pid}）"
