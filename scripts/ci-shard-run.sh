#!/bin/sh
# Execute one L0-L2 shard command and retain local disk-pressure evidence for disk-sensitive shards.
if [ "$#" -lt 2 ]; then
  printf '%s\n' 'Usage: sh scripts/ci-shard-run.sh SHARD_ID COMMAND [ARG...]' >&2
  exit 2
fi

shard_id=$1
shift

# Disk evidence stays on the disk-sensitive shards. Every shard samples memory,
# root free bytes, and root free inodes on one stdout line.
sensitive=0
case "${shard_id}" in
  static | native-nanohost | nanocore-*) sensitive=1 ;;
esac
case "${shard_id}" in
  *[!A-Za-z0-9._-]*) shard_safe='-' ;;
  *) shard_safe=${shard_id} ;;
esac

evidence_dir='temp/ci-shards'
state_file="${evidence_dir}/${shard_id}-execution-state.txt"
evidence_file="${evidence_dir}/${shard_id}-disk-evidence.log"
workspace=${GITHUB_WORKSPACE:-$PWD}
temporary=${TMPDIR:-/tmp}
capture_ok=0
capture_noted=0

note_capture_failure() {
  if [ "${capture_noted}" -eq 1 ]; then
    return 0
  fi
  capture_noted=1
  printf '%s\n' 'evidence capture failed' >&2
}

if [ "${sensitive}" -eq 1 ]; then
  if mkdir -p "${evidence_dir}" 2>/dev/null && [ -w "${evidence_dir}" ]; then
    capture_ok=1
  else
    note_capture_failure
  fi
fi

# Ignore SIGXFSZ only in the subshell that writes evidence. The shard command keeps the default.
write_state() {
  payload=$1
  if [ "${capture_ok}" -ne 1 ]; then
    note_capture_failure
    return 1
  fi
  (
    trap '' XFSZ
    tmp="${state_file}.tmp"
    rm -f "${tmp}" 2>/dev/null || true
    if printf '%s\n' "${payload}" >"${tmp}" 2>/dev/null; then
      actual=$(wc -c <"${tmp}" | tr -d '[:space:]')
      expected=$(printf '%s\n' "${payload}" | wc -c | tr -d '[:space:]')
      if [ "${actual}" = "${expected}" ] && mv "${tmp}" "${state_file}" 2>/dev/null; then
        exit 0
      fi
    fi
    rm -f "${tmp}" 2>/dev/null || true
    exit 1
  ) || note_capture_failure
}

append_line() {
  line=$1
  if [ "${capture_ok}" -ne 1 ]; then
    return 1
  fi
  (
    trap '' XFSZ
    printf '%s\n' "${line}" >>"${evidence_file}" 2>/dev/null
  ) || note_capture_failure
}

# df and du text can contain paths and permission names. Keep only a fixed label and numbers.
df_numbers() {
  raw=$(df -P "$1" "$2" 2>/dev/null) || return 1
  printf '%s\n' "${raw}" | awk 'NR==2 { print $2, $3, $4 }'
}

record_volume() {
  label=$1
  target=$2
  bytes=$(df_numbers -B1 "${target}") || bytes=''
  case "${bytes}" in
    '' | *[!0-9\ ]*)
      append_line "df -B1 ${label} status=unavailable" || true
      ;;
    *)
      size=${bytes%% *}
      rest=${bytes#* }
      used=${rest%% *}
      avail=${rest#* }
      append_line "df -B1 ${label} size=${size} used=${used} avail=${avail}" || true
      ;;
  esac
  inodes=$(df_numbers -i "${target}") || inodes=''
  case "${inodes}" in
    '' | *[!0-9\ ]*)
      append_line "df -i ${label} status=unavailable" || true
      ;;
    *)
      total=${inodes%% *}
      rest=${inodes#* }
      used=${rest%% *}
      free=${rest#* }
      append_line "df -i ${label} inodes=${total} iused=${used} ifree=${free}" || true
      ;;
  esac
}

du_bytes() {
  raw=$(du -sb "$1" 2>/dev/null) || return 1
  printf '%s\n' "${raw}" | awk 'NR==1 { print $1 }'
}

record_dir() {
  label=$1
  target=$2
  bytes=$(du_bytes "${target}") || bytes=''
  case "${bytes}" in
    '' | *[!0-9]*)
      append_line "du -sb ${label} status=unavailable" || true
      ;;
    *)
      append_line "du -sb ${label} bytes=${bytes}" || true
      ;;
  esac
}

record_df() {
  phase=$1
  append_line "--- ${phase} $(date -u +%Y-%m-%dT%H:%M:%SZ) ---" || true
  record_volume root /
  record_volume workspace "${workspace}"
  record_volume temporary "${temporary}"
}

record_sizes() {
  phase=$1
  append_line "--- ${phase} directory bytes $(date -u +%Y-%m-%dT%H:%M:%SZ) ---" || true
  record_dir .turbo .turbo
  record_dir target target
  record_dir apps/nanohost/target apps/nanohost/target
  record_dir temporary "${temporary}"
}

# One stdout line. A name is a test-file basename or Core. No other argument and no environment.
# free is available bytes on the root filesystem. inodes is its free inode count. A failed df prints a dash.
record_mem() {
  avail=$(awk '/^MemAvailable:/ { print $2; exit }' /proc/meminfo 2>/dev/null) || return 0
  case "${avail}" in
    '' | *[!0-9]*) return 0 ;;
  esac
  rows=''
  node_count=0
  node_rss=0
  for proc_cmd in /proc/[0-9]*/cmdline; do
    pid=${proc_cmd#/proc/}
    pid=${pid%/cmdline}
    case "${pid}" in
      '' | *[!0-9]*) continue ;;
    esac
    exe=$(readlink "/proc/${pid}/exe" 2>/dev/null) || continue
    case "${exe}" in
      */node | */'node (deleted)') ;;
      *) continue ;;
    esac
    rss=$(awk '/^VmRSS:/ { print $2; exit }' "/proc/${pid}/status" 2>/dev/null) || continue
    case "${rss}" in
      '' | *[!0-9]*) continue ;;
    esac
    label=$(tr '\000' '\n' <"${proc_cmd}" 2>/dev/null | awk '
      {
        n = split($0, parts, "/")
        base = parts[n]
        if (base ~ /^[A-Za-z0-9._-]+$/ && base ~ /\.test\.(ts|tsx|mts|cts|js|mjs|cjs)$/) {
          print base
          exit
        }
      }') || label=''
    case "${label}" in
      '') label=Core ;;
      *[!A-Za-z0-9._-]*) label=Core ;;
    esac
    rows="${rows}${rss} ${label}
"
    node_count=$((node_count + 1))
    node_rss=$((node_rss + rss))
  done
  top=$(printf '%s\n' "${rows}" | sort -nr 2>/dev/null | awk 'NF >= 2 && NR <= 3 { printf "%s%s:%s", sep, $2, $1; sep = "," }') || top=''
  case "${top}" in
    '') top='-' ;;
  esac
  free_bytes='-'
  free_inodes='-'
  disk_bytes=$(df_numbers -B1 /) || disk_bytes=''
  case "${disk_bytes}" in
    '' | *[!0-9\ ]*) ;;
    *)
      disk_rest=${disk_bytes#* }
      disk_rest=${disk_rest#* }
      case "${disk_rest}" in
        '' | *[!0-9]*) ;;
        *) free_bytes=${disk_rest}B ;;
      esac
      ;;
  esac
  disk_inodes=$(df_numbers -i /) || disk_inodes=''
  case "${disk_inodes}" in
    '' | *[!0-9\ ]*) ;;
    *)
      disk_rest=${disk_inodes#* }
      disk_rest=${disk_rest#* }
      case "${disk_rest}" in
        '' | *[!0-9]*) ;;
        *) free_inodes=${disk_rest} ;;
      esac
      ;;
  esac
  printf 'mem shard=%s avail=%skB node=%s rss=%skB top=%s free=%s inodes=%s\n' \
    "${shard_safe}" "${avail}" "${node_count}" "${node_rss}" "${top}" "${free_bytes}" "${free_inodes}"
}

sampler_pid=''
sleep_pid_file=$(mktemp 2>/dev/null) || sleep_pid_file=''
if [ "${sensitive}" -eq 1 ] && [ "${capture_ok}" -eq 1 ]; then
  write_state 'execution_result=incomplete' || true
  record_df before
  record_sizes before
fi
if [ -n "${sleep_pid_file}" ]; then
  (
    while :; do
      sleep 15 &
      sleep_pid=$!
      printf '%s\n' "${sleep_pid}" >"${sleep_pid_file}" || exit 0
      wait "${sleep_pid}" || exit 0
      record_mem || true
      if [ "${sensitive}" -eq 1 ] && [ "${capture_ok}" -eq 1 ]; then
        record_df sample || true
      fi
    done
  ) &
  sampler_pid=$!
fi

"$@"
status=$?

if [ -n "${sampler_pid}" ]; then
  kill "${sampler_pid}" 2>/dev/null || true
  if [ -r "${sleep_pid_file}" ]; then
    sleep_pid=$(cat "${sleep_pid_file}" 2>/dev/null) || sleep_pid=''
    case "${sleep_pid}" in
      '' | *[!0-9]*) ;;
      *) kill "${sleep_pid}" 2>/dev/null || true ;;
    esac
  fi
  wait "${sampler_pid}" 2>/dev/null || true
fi
if [ -n "${sleep_pid_file}" ]; then
  rm -f "${sleep_pid_file}"
fi
if [ "${sensitive}" -eq 1 ] && [ "${capture_ok}" -eq 1 ]; then
  record_df after
  record_sizes after
  if [ "${status}" -eq 0 ]; then
    result=completed
  else
    result=failed
  fi
  payload=$(printf 'execution_result=%s\nexit_status=%s' "${result}" "${status}")
  write_state "${payload}" || true
fi
exit "${status}"
