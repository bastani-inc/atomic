#!/bin/sh

set -eu
set -f

# Capture the caller's locale before forcing the C locale so the progress bar
# and banner can tell whether the terminal expects UTF-8.
CALLER_LOCALE=${LC_ALL:-${LC_CTYPE:-${LANG:-}}}
LC_ALL=C
export LC_ALL

case $CALLER_LOCALE in
    *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) CALLER_UTF8=1 ;;
    *) CALLER_UTF8=0 ;;
esac

# Plain mode: no escape sequences, no carriage returns, no bar, no banner.
if [ ! -t 1 ] || [ -n "${NO_COLOR+x}" ] || [ -n "${CI+x}" ] || [ "${TERM:-dumb}" = dumb ]; then
    OUTPUT_MODE='plain'
else
    OUTPUT_MODE='tty'
fi

if [ "$OUTPUT_MODE" = tty ]; then
    MUTED=$(printf '\033[0;2m')
    ACCENT=$(printf '\033[38;5;214m')
    RESET=$(printf '\033[0m')
    if [ -t 2 ]; then
        ERROR_COLOR=$(printf '\033[0;31m')
        ERROR_RESET=$RESET
    else
        ERROR_COLOR=
        ERROR_RESET=
    fi
else
    MUTED=
    ACCENT=
    RESET=
    ERROR_COLOR=
    ERROR_RESET=
fi

REPOSITORY=bastani-inc/atomic
GITHUB_WEB=https://github.com
GITHUB_API=https://api.github.com
CHECKSUM_FILE=SHA256SUMS
DOCS_URL=https://docs.bastani.ai/quickstart
PROGRESS_WIDTH=50
NEWLINE=$(printf '\n_')
NEWLINE=${NEWLINE%_}
CARRIAGE_RETURN=$(printf '\r_')
CARRIAGE_RETURN=${CARRIAGE_RETURN%_}

usage() {
    printf '%s\n' 'Atomic release archive installer

Usage:
  install.sh [--ref <tag> | --ref=<tag> | -r <tag>] [--force] [--help]

Options:
  --ref <tag>   Install the exact GitHub release tag.
  --ref=<tag>   Install the exact GitHub release tag.
  -r <tag>      Install the exact GitHub release tag.
  --force       Reinstall even when the requested version is already installed and healthy.
  --help        Show this help and exit.

An existing healthy install of the requested release (or of the latest release
when none is requested) is left untouched and nothing is downloaded.

Environment:
  ATOMIC_VERSION      Exact release tag when --ref is not supplied.
  ATOMIC_FORCE_INSTALL
                      Set to 1 to behave like --force.
  ATOMIC_INSTALL_DIR  Installation root (default: $HOME/.local/share/atomic).
  ATOMIC_BIN_DIR      Directory containing the atomic link (default: $HOME/.local/bin).
  GITHUB_TOKEN        Optional GitHub API token (preferred over GH_TOKEN).
  GH_TOKEN            Optional GitHub API token.
  NO_COLOR            Disable colour and progress output (plain mode).
                      Plain mode is also used when stdout is not a terminal,
                      TERM is dumb or unset, or CI is set.
  ATOMIC_RELEASE_BASE_URL
                      Testing only: base URL serving <asset> and SHA256SUMS.'
}

fail() {
    printf '%serror:%s %s\n' "$ERROR_COLOR" "$ERROR_RESET" "$*" >&2
    exit 1
}

normalize_absolute_path() {
    normalize_remaining=${1#/}
    normalize_result=
    while [ -n "$normalize_remaining" ]; do
        case $normalize_remaining in
            */*)
                normalize_segment=${normalize_remaining%%/*}
                normalize_remaining=${normalize_remaining#*/}
                ;;
            *)
                normalize_segment=$normalize_remaining
                normalize_remaining=
                ;;
        esac
        case $normalize_segment in
            ''|.) ;;
            ..)
                case $normalize_result in
                    */*) normalize_result=${normalize_result%/*} ;;
                    *) normalize_result= ;;
                esac
                ;;
            *)
                if [ -n "$normalize_result" ]; then
                    normalize_result=$normalize_result/$normalize_segment
                else
                    normalize_result=$normalize_segment
                fi
                ;;
        esac
    done
    if [ -n "$normalize_result" ]; then
        printf '/%s' "$normalize_result"
    else
        printf '/'
    fi
}

canonicalize_existing_prefix() {
    canonical_input=$1
    canonical_probe=$canonical_input
    canonical_suffix=

    while [ ! -d "$canonical_probe" ]; do
        canonical_segment=${canonical_probe##*/}
        if [ -n "$canonical_suffix" ]; then
            canonical_suffix=$canonical_segment/$canonical_suffix
        else
            canonical_suffix=$canonical_segment
        fi
        canonical_parent=${canonical_probe%/*}
        [ -n "$canonical_parent" ] || canonical_parent=/
        [ "$canonical_parent" != "$canonical_probe" ] || break
        canonical_probe=$canonical_parent
    done

    canonical_physical=$(CDPATH= cd -P "$canonical_probe" 2>/dev/null && pwd && printf '_') || return 1
    canonical_physical=${canonical_physical%_}
    canonical_physical=${canonical_physical%"$NEWLINE"}
    if [ -n "$canonical_suffix" ]; then
        normalize_absolute_path "$canonical_physical/$canonical_suffix"
    else
        normalize_absolute_path "$canonical_physical"
    fi
}

reject_dangling_symlink_path() {
    dangling_input=$1
    dangling_label=${2:-ATOMIC_BIN_DIR}
    dangling_probe=/
    dangling_remaining=${dangling_input#/}
    while [ -n "$dangling_remaining" ]; do
        case $dangling_remaining in
            */*)
                dangling_segment=${dangling_remaining%%/*}
                dangling_remaining=${dangling_remaining#*/}
                ;;
            *)
                dangling_segment=$dangling_remaining
                dangling_remaining=
                ;;
        esac
        case $dangling_segment in
            ''|.) ;;
            ..)
                case $dangling_probe in
                    /) ;;
                    *)
                        dangling_probe=${dangling_probe%/*}
                        [ -n "$dangling_probe" ] || dangling_probe=/
                        ;;
                esac
                ;;
            *)
                case $dangling_probe in
                    /) dangling_probe=/$dangling_segment ;;
                    *) dangling_probe=$dangling_probe/$dangling_segment ;;
                esac
                if [ -L "$dangling_probe" ] && [ ! -d "$dangling_probe" ]; then
                    fail "$dangling_label contains an unresolved symbolic link; refusing an unresolvable path: $dangling_probe"
                fi
                ;;
        esac
    done
}

percent_encode() {
    percent_input=$1
    percent_output=
    while [ -n "$percent_input" ]; do
        percent_character=${percent_input%"${percent_input#?}"}
        percent_input=${percent_input#?}
        case $percent_character in
            [abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._~-])
                percent_output=$percent_output$percent_character
                ;;
            *)
                percent_decimal=$(printf '%d' "'$percent_character")
                if [ "$percent_decimal" -lt 0 ]; then
                    percent_decimal=$((percent_decimal + 256))
                fi
                percent_output=$percent_output%$(printf '%02X' "$percent_decimal")
                ;;
        esac
    done
    printf '%s\n' "$percent_output"
}

hex_nibble() {
    case $1 in
        0|1|2|3|4|5|6|7|8|9) printf '%s' "$1" ;;
        A|a) printf 10 ;;
        B|b) printf 11 ;;
        C|c) printf 12 ;;
        D|d) printf 13 ;;
        E|e) printf 14 ;;
        F|f) printf 15 ;;
        *) return 1 ;;
    esac
}

percent_decode() {
    decode_input=$1
    decode_output=
    while [ -n "$decode_input" ]; do
        decode_character=${decode_input%"${decode_input#?}"}
        if [ "$decode_character" = % ]; then
            decode_after_percent=${decode_input#?}
            decode_high=${decode_after_percent%"${decode_after_percent#?}"}
            decode_after_high=${decode_after_percent#?}
            decode_low=${decode_after_high%"${decode_after_high#?}"}
            [ -n "$decode_high" ] && [ -n "$decode_low" ] || return 1
            decode_high_value=$(hex_nibble "$decode_high") || return 1
            decode_low_value=$(hex_nibble "$decode_low") || return 1
            decode_decimal=$((decode_high_value * 16 + decode_low_value))
            # NUL cannot be held in a shell string, and a decoded newline would be lost to
            # command substitution, so neither decodes.
            [ "$decode_decimal" -ne 0 ] && [ "$decode_decimal" -ne 10 ] || return 1
            decode_octal=$(printf '%03o' "$decode_decimal")
            decode_output=$decode_output$(printf "\\$decode_octal")
            decode_input=${decode_after_high#?}
        else
            decode_output=$decode_output$decode_character
            decode_input=${decode_input#?}
        fi
    done
    printf '%s\n' "$decode_output"
}

REQUESTED_REF=${ATOMIC_VERSION:-}
UPDATE_FROM=
UPDATE_ARCHIVE=
UPDATE_LAYOUT=current
FORCE_INSTALL=0
if [ "${ATOMIC_FORCE_INSTALL:-}" = 1 ]; then
    FORCE_INSTALL=1
fi
while [ "$#" -gt 0 ]; do
    case $1 in
        --ref)
            shift
            [ "$#" -gt 0 ] || fail "--ref requires a release tag"
            [ -n "$1" ] || fail "--ref requires a non-empty release tag"
            REQUESTED_REF=$1
            ;;
        --ref=*)
            REQUESTED_REF=${1#--ref=}
            [ -n "$REQUESTED_REF" ] || fail "--ref requires a non-empty release tag"
            ;;
        -r)
            shift
            [ "$#" -gt 0 ] || fail "-r requires a release tag"
            [ -n "$1" ] || fail "-r requires a non-empty release tag"
            REQUESTED_REF=$1
            ;;
        --update-from)
            shift
            [ "$#" -gt 0 ] || fail "missing running launcher"
            UPDATE_FROM=$1
            ;;
        --update-archive)
            shift
            [ "$#" -gt 0 ] || fail "missing verified archive"
            UPDATE_ARCHIVE=$1
            ;;
        --legacy-layout)
            UPDATE_LAYOUT=legacy
            ;;
        --force)
            FORCE_INSTALL=1
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            fail "unknown option: $1"
            ;;
    esac
    shift
done

START_WORKING_DIR=$(pwd -P && printf '_') || fail "unable to resolve the current working directory"
START_WORKING_DIR=${START_WORKING_DIR%_}
START_WORKING_DIR=${START_WORKING_DIR%"$NEWLINE"}
INSTALL_ROOT=${ATOMIC_INSTALL_DIR:-${HOME:?HOME is not set}/.local/share/atomic}
BIN_DIR=${ATOMIC_BIN_DIR:-${HOME:?HOME is not set}/.local/bin}
case $INSTALL_ROOT in
    /*) ;;
    *) INSTALL_ROOT=$START_WORKING_DIR/$INSTALL_ROOT ;;
esac
case $BIN_DIR in
    /*) ;;
    *) BIN_DIR=$START_WORKING_DIR/$BIN_DIR ;;
esac
INSTALL_ROOT=$(normalize_absolute_path "$INSTALL_ROOT" && printf '_')
INSTALL_ROOT=${INSTALL_ROOT%_}
BIN_DIR=$(normalize_absolute_path "$BIN_DIR" && printf '_')
BIN_DIR=${BIN_DIR%_}
reject_dangling_symlink_path "$INSTALL_ROOT" ATOMIC_INSTALL_DIR
reject_dangling_symlink_path "$BIN_DIR" ATOMIC_BIN_DIR
BIN_PATH=$BIN_DIR/atomic
PHYSICAL_INSTALL_ROOT=$(canonicalize_existing_prefix "$INSTALL_ROOT" && printf '_') ||
    fail "unable to resolve ATOMIC_INSTALL_DIR: $INSTALL_ROOT"
PHYSICAL_INSTALL_ROOT=${PHYSICAL_INSTALL_ROOT%_}
PHYSICAL_BIN_PATH=$(canonicalize_existing_prefix "$BIN_PATH" && printf '_') ||
    fail "unable to resolve ATOMIC_BIN_DIR/atomic: $BIN_PATH"
PHYSICAL_BIN_PATH=${PHYSICAL_BIN_PATH%_}
case $PHYSICAL_INSTALL_ROOT/ in
    "$PHYSICAL_BIN_PATH/"*)
        fail "ATOMIC_INSTALL_DIR cannot equal ATOMIC_BIN_DIR/atomic or be inside that launcher path: $INSTALL_ROOT"
        ;;
esac
for owned_child in current versions; do
    for owned_root in "$INSTALL_ROOT" "$PHYSICAL_INSTALL_ROOT"; do
        case $owned_root in
            /) owned_path=/$owned_child ;;
            *) owned_path=$owned_root/$owned_child ;;
        esac
        for owned_candidate in "$BIN_PATH" "$PHYSICAL_BIN_PATH"; do
            case $owned_candidate in
                "$owned_path"|"$owned_path"/*)
                    fail "ATOMIC_BIN_DIR cannot be inside ATOMIC_INSTALL_DIR/$owned_child; the installer replaces that path: $BIN_DIR"
                    ;;
            esac
        done
    done
done
if [ -d "$BIN_PATH" ] && [ ! -L "$BIN_PATH" ]; then
    fail "ATOMIC_BIN_DIR/atomic is an unexpected directory; refusing to replace it: $BIN_PATH"
fi

for required_command in uname tar mkdir mv chmod ln rm rmdir; do
    command -v "$required_command" >/dev/null 2>&1 || fail "required command not found: $required_command"
done

if [ -n "$UPDATE_ARCHIVE" ]; then
    [ -n "$UPDATE_FROM" ] && [ -n "$REQUESTED_REF" ] || fail "self-update requires the running launcher and a release tag"
    DOWNLOADER=
elif command -v curl >/dev/null 2>&1; then
    DOWNLOADER=curl
elif command -v wget >/dev/null 2>&1; then
    DOWNLOADER=wget
else
    fail "curl or wget is required"
fi

if command -v sha256sum >/dev/null 2>&1; then
    CHECKSUM_TOOL=sha256sum
elif command -v shasum >/dev/null 2>&1; then
    CHECKSUM_TOOL=shasum
elif command -v openssl >/dev/null 2>&1; then
    CHECKSUM_TOOL=openssl
else
    fail "sha256sum, shasum, or openssl is required"
fi

LAUNCHER_RECORD=.atomic-launcher.sha256
# How long BusyBox wget may take to bring github.com's answer to the release probe.
RELEASE_PROBE_TIMEOUT_SECONDS=10

# The SHA-256 of a file, as lowercase hex.
sha256_of() {
    case $CHECKSUM_TOOL in
        sha256sum) sha256_output=$(sha256sum "$1") || return 1 ;;
        shasum) sha256_output=$(shasum -a 256 "$1") || return 1 ;;
        openssl) sha256_output=$(openssl dgst -sha256 "$1") || return 1 ;;
    esac
    set -- $sha256_output
    if [ "$CHECKSUM_TOOL" = openssl ]; then
        for sha256_word in "$@"; do
            sha256_value=$sha256_word
        done
    else
        sha256_value=$1
    fi
    printf '%s' "$sha256_value"
}

HOST_OS=$(uname -s 2>/dev/null) || fail "unable to determine the host operating system"
HOST_MACHINE=$(uname -m 2>/dev/null) || fail "unable to determine the host architecture"

if [ "$HOST_OS" = Darwin ]; then
    if command -v sysctl >/dev/null 2>&1; then
        arm64_capable=$(sysctl -in hw.optional.arm64 2>/dev/null || :)
    elif [ -x /usr/sbin/sysctl ]; then
        arm64_capable=$(/usr/sbin/sysctl -in hw.optional.arm64 2>/dev/null || :)
    else
        arm64_capable=
    fi
    if [ "$arm64_capable" = 1 ]; then
        HOST_MACHINE=arm64
    fi
fi

case $HOST_MACHINE in
    x86_64|amd64) HOST_ARCH=x64 ;;
    arm64|aarch64) HOST_ARCH=arm64 ;;
    *) fail "unsupported architecture: $HOST_MACHINE" ;;
esac

case $HOST_OS in
    Darwin)
        case $HOST_ARCH in
            arm64) ASSET_NAME=atomic-darwin-arm64.tar.gz ;;
            x64) ASSET_NAME=atomic-darwin-x64.tar.gz ;;
        esac
        ;;
    Linux)
        if [ -n "${ANDROID_ROOT:-}" ] || [ -n "${ANDROID_DATA:-}" ] || [ -n "${TERMUX_VERSION:-}" ] ||
            [ -e /system/bin/linker ] || [ -e /system/bin/linker64 ]; then
            fail "unsupported Linux libc: bionic"
        fi

        if [ -f /etc/alpine-release ]; then
            LIBC_SUFFIX=-musl
        else
            command -v ldd >/dev/null 2>&1 || fail "unable to identify Linux libc: ldd not found"
            ldd_version=$(ldd --version 2>&1 || :)
            case $ldd_version in
                *uClibc*|*uclibc*|*UCLIBC*) fail "unsupported Linux libc: uClibc" ;;
                *bionic*|*Bionic*|*BIONIC*) fail "unsupported Linux libc: bionic" ;;
                *musl*|*Musl*|*MUSL*) LIBC_SUFFIX=-musl ;;
                *GLIBC*|*glibc*|*GNU\ libc*|*GNU\ C\ Library*) LIBC_SUFFIX= ;;
                *) fail "unsupported Linux libc: unknown" ;;
            esac
        fi
        case "$HOST_ARCH$LIBC_SUFFIX" in
            x64) ASSET_NAME=atomic-linux-x64.tar.gz ;;
            arm64) ASSET_NAME=atomic-linux-arm64.tar.gz ;;
            x64-musl) ASSET_NAME=atomic-linux-x64-musl.tar.gz ;;
            arm64-musl) ASSET_NAME=atomic-linux-arm64-musl.tar.gz ;;
        esac
        ;;
    *)
        fail "unsupported operating system: $HOST_OS"
        ;;
esac

VERSIONS_DIR=
CURRENT_PATH=

set -- "${GITHUB_TOKEN:-}" "${GH_TOKEN:-}"
unset GITHUB_TOKEN GH_TOKEN TOKEN
TOKEN=$1
if [ -z "$TOKEN" ]; then
    TOKEN=$2
fi
set --
token_line_feed=$(printf '\n_')
token_line_feed=${token_line_feed%_}
token_carriage_return=$(printf '\r_')
token_carriage_return=${token_carriage_return%_}
case $TOKEN in
    *"$token_line_feed"*|*"$token_carriage_return"*) fail "GitHub API token contains a forbidden newline" ;;
esac

ORIGINAL_UMASK=$(umask)
umask 077
TEMP_BASE=${TMPDIR:-/tmp}/atomic-install.$$
TEMP_DIR=$TEMP_BASE
TEMP_ATTEMPT=0
while ! mkdir "$TEMP_DIR" 2>/dev/null; do
    TEMP_ATTEMPT=$((TEMP_ATTEMPT + 1))
    [ "$TEMP_ATTEMPT" -lt 100 ] || fail "unable to create a temporary directory under ${TMPDIR:-/tmp}"
    TEMP_DIR=$TEMP_BASE.$TEMP_ATTEMPT
done

TRANSACTION_ID=$$.$TEMP_ATTEMPT
ARCHIVE_PATH=$TEMP_DIR/$ASSET_NAME
CHECKSUM_PATH=$TEMP_DIR/$CHECKSUM_FILE
API_AUTH_PATH=$TEMP_DIR/github-api-auth
API_BODY_PATH=$TEMP_DIR/github-api-body
API_HEADERS_PATH=$TEMP_DIR/github-api-headers
EXTRACT_ROOT=$TEMP_DIR/extract
PAYLOAD_ROOT=
VERSION_PATH=
VERSION_STAGE=
VERSION_BACKUP=
CURRENT_NEXT=
CURRENT_BACKUP=
BIN_NEXT=
BIN_BACKUP=
VERSION_INSTALLED=0
VERSION_BACKED_UP=0
CURRENT_INSTALLED=0
CURRENT_BACKED_UP=0
BIN_INSTALLED=0
BIN_BACKED_UP=0
INSTALL_COMMITTED=0
INSTALL_LOCK_PATH=
INSTALL_LOCK_OWNER=
INSTALL_LOCK_HELD=0
TAKEOVER_EMPTY_POLLS=0
CURRENT_SWITCHED=0
PREVIOUS_CURRENT_TARGET=
CURRENT_PATH=
VERSIONS_DIR=
VERSION_COPY=
MV_NO_FOLLOW=
CREATED_INSTALL_ROOT=0
CREATED_VERSIONS_DIR=0
CREATED_BIN_DIR=0
INSTALL_DIRECTORY_STOP=
BIN_DIRECTORY_STOP=
ROLLBACK_RETRY_LIMIT=3
DOWNLOAD_PID=
CURSOR_HIDDEN=0

path_exists() {
    [ -e "$1" ] || [ -L "$1" ]
}

link_target() {
    if command -v readlink >/dev/null 2>&1; then
        readlink "$1"
        return
    fi
    command -v ls >/dev/null 2>&1 || return 1
    link_listing=$(ls -ld "$1") || return 1
    printf '%s\n' "${link_listing#* -> }"
}

# The start time of process $1, so a lock whose owner exited is not kept alive by a new process with the same id.
process_start_of() {
    if [ -r "/proc/$1/stat" ]; then
        process_stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 0
        process_stat=${process_stat##*) }
        # shellcheck disable=SC2086 # split the fields after the command name
        set -- $process_stat
        [ "$#" -ge 20 ] && shift 19 && printf '%s' "$1"
        return 0
    fi
    # ps prints the start time with the caller's time zone and locale: fix both, so every installer reads the same text.
    LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2>/dev/null | tr -d ' ' || :
}

process_is_running() {
    [ -n "$1" ] || return 1
    if [ -d /proc/self ]; then
        [ -d "/proc/$1" ]
        return
    fi
    ps -p "$1" >/dev/null 2>&1 && return 0
    kill -0 "$1" 2>/dev/null
}

# A lock line is "<pid> <start> <transaction>"; its owner is gone when that pid no longer runs, or now runs a
# process that started at another time.
lock_owner_is_gone() {
    # shellcheck disable=SC2086 # split the lock line into its fields
    set -- $1
    [ "$#" -ge 1 ] || return 1
    process_is_running "$1" || return 0
    [ "$#" -ge 3 ] || return 1
    lock_owner_start=$(process_start_of "$1")
    [ -n "$lock_owner_start" ] && [ "$lock_owner_start" != "$2" ]
}

# Remove a lock whose owner is gone. Takeovers are serialized by a takeover directory (mkdir), so two waiters never
# remove each other's new lock; under it the lock is read again, and only a lock whose owner is still gone (or that
# is still empty) is renamed aside, read once more there, and removed. A live lock found there is linked back with
# `ln`, which never replaces. A takeover directory whose owner is gone is removed.
take_over_stale_install_lock() {
    takeover_dir=$INSTALL_LOCK_PATH.takeover
    if mkdir "$takeover_dir" 2>/dev/null; then
        printf '%s\n' "$INSTALL_LOCK_OWNER" > "$takeover_dir/owner" 2>/dev/null || :
        takeover_line=$(cat "$INSTALL_LOCK_PATH" 2>/dev/null) || takeover_line=
        if path_exists "$INSTALL_LOCK_PATH" && { [ -z "$takeover_line" ] || lock_owner_is_gone "$takeover_line"; }; then
            stale_reap=$INSTALL_LOCK_PATH.stale-$TRANSACTION_ID
            if mv "$INSTALL_LOCK_PATH" "$stale_reap" 2>/dev/null; then
                stale_seen=$(cat "$stale_reap" 2>/dev/null) || stale_seen=
                if [ "$stale_seen" != "$takeover_line" ]; then
                    ln "$stale_reap" "$INSTALL_LOCK_PATH" 2>/dev/null || :
                fi
                rm -f "$stale_reap"
            fi
        fi
        rm -rf "$takeover_dir"
        return 0
    fi
    takeover_owner=$(cat "$takeover_dir/owner" 2>/dev/null) || takeover_owner=
    if [ -n "$takeover_owner" ]; then
        TAKEOVER_EMPTY_POLLS=0
        if lock_owner_is_gone "$takeover_owner"; then
            rm -rf "$takeover_dir"
        fi
    else
        # Created but not yet written, or left empty by a waiter that was killed right then.
        TAKEOVER_EMPTY_POLLS=$((TAKEOVER_EMPTY_POLLS + 1))
        if [ "$TAKEOVER_EMPTY_POLLS" -ge 5 ]; then
            TAKEOVER_EMPTY_POLLS=0
            rm -rf "$takeover_dir"
        fi
    fi
    sleep 1
}

# One installer at a time per install root: held from before the installed version is read until exit.
acquire_install_lock() {
    INSTALL_LOCK_PATH=$INSTALL_ROOT/.install.lock
    INSTALL_LOCK_OWNER="$$ $(process_start_of "$$") $TRANSACTION_ID"
    lock_waited=0
    lock_empty_polls=0
    lock_announced=0
    while :; do
        if (set -C && printf '%s\n' "$INSTALL_LOCK_OWNER" > "$INSTALL_LOCK_PATH") 2>/dev/null; then
            INSTALL_LOCK_HELD=1
            return 0
        fi
        lock_holder=$(cat "$INSTALL_LOCK_PATH" 2>/dev/null) || lock_holder=
        if [ -z "$lock_holder" ]; then
            # Created but not yet written, or left empty by an installer that was killed right then.
            lock_empty_polls=$((lock_empty_polls + 1))
            if [ "$lock_empty_polls" -ge 5 ] && path_exists "$INSTALL_LOCK_PATH"; then
                take_over_stale_install_lock
                continue
            fi
        else
            lock_empty_polls=0
            if lock_owner_is_gone "$lock_holder"; then
                take_over_stale_install_lock
                continue
            fi
        fi
        if [ "$lock_announced" -eq 0 ]; then
            lock_announced=1
            printf '%sWaiting for another atomic installer (process %s) to finish...%s\n' \
                "$MUTED" "${lock_holder%% *}" "$RESET" >&2
        fi
        [ "$lock_waited" -lt "$INSTALL_LOCK_TIMEOUT" ] ||
            fail "another atomic installer (process ${lock_holder%% *}) is still running; rerun after it finishes"
        sleep 1
        lock_waited=$((lock_waited + 1))
    done
}

holds_install_lock() {
    [ "$INSTALL_LOCK_HELD" -eq 1 ] || return 1
    lock_contents=$(cat "$INSTALL_LOCK_PATH" 2>/dev/null) || return 1
    [ "$lock_contents" = "$INSTALL_LOCK_OWNER" ]
}

release_install_lock() {
    if [ "$INSTALL_LOCK_HELD" -eq 1 ]; then
        holds_install_lock && rm -f "$INSTALL_LOCK_PATH"
        INSTALL_LOCK_HELD=0
    fi
}

# Is the payload in directory $1 a complete install?
payload_is_complete() {
    [ -f "$1/atomic" ] && [ -x "$1/atomic" ] || return 1
    for required_file in package.json app.js native-modifiers.js native-module-path.js native-platform.js; do
        # Older verified releases did not keep all runtime code in separate files.
        [ "${2:-current}" = legacy ] && [ "$required_file" != package.json ] && continue
        [ -f "$1/$required_file" ] || return 1
    done
    for required_directory in builtin node_modules; do
        [ -d "$1/$required_directory" ] || return 1
    done
}

# Find how this mv renames a symlink over a symlink to a directory instead of moving it into that directory:
# GNU and BusyBox mv take -T, BSD and macOS mv take -h. Without either, `current` is switched in two steps.
probe_mv_no_follow() {
    probe_root=$TEMP_DIR/mv-probe
    for probe_flag in -T -h; do
        rm -rf "$probe_root"
        mkdir -p "$probe_root/a" "$probe_root/b" || return 0
        ln -s a "$probe_root/link" && ln -s b "$probe_root/next" || return 0
        if mv "$probe_flag" "$probe_root/next" "$probe_root/link" 2>/dev/null &&
            [ -L "$probe_root/link" ] && [ ! -e "$probe_root/next" ] && [ ! -e "$probe_root/a/next" ] &&
            [ "$probe_root/link" -ef "$probe_root/b" ]; then
            MV_NO_FOLLOW=$probe_flag
            break
        fi
    done
    rm -rf "$probe_root"
}

# Point `current` at $1 (relative to the install root) with one rename, so it always resolves to a complete version.
switch_current() {
    rm -f "$CURRENT_NEXT"
    ln -s "$1" "$CURRENT_NEXT" || return 1
    if [ -n "$MV_NO_FOLLOW" ]; then
        CURRENT_SWITCHED=1
        mv "$MV_NO_FOLLOW" "$CURRENT_NEXT" "$CURRENT_PATH"
    else
        CURRENT_INSTALLED=1
        if path_exists "$CURRENT_PATH" && [ "$CURRENT_BACKED_UP" -eq 0 ]; then
            CURRENT_BACKED_UP=1
            mv "$CURRENT_PATH" "$CURRENT_BACKUP"
        else
            rm -f "$CURRENT_PATH"
        fi
        mv "$CURRENT_NEXT" "$CURRENT_PATH"
    fi
}

# Whether bin entry $1 belongs to this install root: a link into it. Other install roots may share the bin directory,
# and their installers do not take this root's lock.
bin_entry_is_ours() {
    [ -L "$1" ] || return 1
    bin_entry_target=$(link_target "$1" 2>/dev/null) || return 1
    case $bin_entry_target in
        "$INSTALL_ROOT"/*) return 0 ;;
    esac
    return 1
}

# Under the lock no other installer is running, so what a killed installer left behind can go: temporary links and
# staged copies always (unless `current` resolves to one), backups once `current` resolves to a complete version.
sweep_install_leftovers() {
    [ "$INSTALL_LOCK_HELD" -eq 1 ] || return 0
    set +f
    sweep_install_leftovers_globbing
    sweep_status=$?
    set -f
    return "$sweep_status"
}

sweep_install_leftovers_globbing() {
    sweep_current=$INSTALL_ROOT/current
    sweep_bin_backup=
    if ! path_exists "$sweep_current"; then
        # A killed earlier installer may have moved `current` aside: put the newest such pointer back.
        for sweep_entry in "$INSTALL_ROOT"/.current-backup-*; do
            path_exists "$sweep_entry" || continue
            [ -L "$sweep_entry" ] && [ -d "$sweep_entry" ] && payload_is_complete "$sweep_entry" || continue
            mv "$sweep_entry" "$sweep_current" 2>/dev/null && break
        done
    fi
    if ! path_exists "$BIN_PATH"; then
        for sweep_entry in "$BIN_DIR"/.atomic-backup-*; do
            bin_entry_is_ours "$sweep_entry" || continue
            mv "$sweep_entry" "$BIN_PATH" 2>/dev/null && break
        done
    fi
    sweep_healthy=0
    [ -d "$sweep_current" ] && payload_is_complete "$sweep_current" && sweep_healthy=1
    for sweep_entry in "$INSTALL_ROOT"/versions/.stage-* "$INSTALL_ROOT"/versions/.tmp-* \
        "$INSTALL_ROOT"/.current-[0-9]* "$INSTALL_ROOT"/.install.lock.stale-* "$BIN_DIR"/.atomic-[0-9]*; do
        path_exists "$sweep_entry" || continue
        case ${sweep_entry##*/} in
            *-"$TRANSACTION_ID") continue ;;
        esac
        case $sweep_entry in
            "$BIN_DIR"/.atomic-*) bin_entry_is_ours "$sweep_entry" || continue ;;
        esac
        # shellcheck disable=SC3013 # -ef compares physical directories
        if [ -d "$sweep_entry" ] && [ ! -L "$sweep_entry" ] && [ "$sweep_current" -ef "$sweep_entry" ]; then
            continue
        fi
        rm -rf "$sweep_entry" 2>/dev/null || :
    done
    [ "$sweep_healthy" -eq 1 ] || return 0
    for sweep_entry in "$INSTALL_ROOT"/versions/.backup-* "$INSTALL_ROOT"/.current-backup-* "$BIN_DIR"/.atomic-backup-*; do
        path_exists "$sweep_entry" || continue
        case ${sweep_entry##*/} in
            *-"$TRANSACTION_ID") continue ;;
        esac
        case $sweep_entry in
            "$BIN_DIR"/.atomic-*) bin_entry_is_ours "$sweep_entry" || continue ;;
        esac
        # shellcheck disable=SC3013 # -ef compares physical directories
        if [ -d "$sweep_entry" ] && [ ! -L "$sweep_entry" ] && [ "$sweep_current" -ef "$sweep_entry" ]; then
            continue
        fi
        rm -rf "$sweep_entry" 2>/dev/null || :
    done
}

nearest_existing_directory() {
    existing_candidate=$1
    while [ ! -d "$existing_candidate" ]; do
        existing_parent=${existing_candidate%/*}
        [ -n "$existing_parent" ] || existing_parent=/
        [ "$existing_parent" != "$existing_candidate" ] || return 1
        existing_candidate=$existing_parent
    done
    printf '%s' "$existing_candidate"
}

remove_created_empty_path() {
    created_candidate=$1
    created_stop=$2
    while [ -n "$created_candidate" ] && [ "$created_candidate" != "$created_stop" ]; do
        if ! rmdir "$created_candidate" 2>/dev/null; then
            return
        fi
        created_parent=${created_candidate%/*}
        [ -n "$created_parent" ] || created_parent=/
        [ "$created_parent" != "$created_candidate" ] || return
        created_candidate=$created_parent
    done
}

rollback_once() {
    rollback_incomplete=0

    if [ "$BIN_INSTALLED" -eq 1 ]; then
        if ! path_exists "$BIN_PATH"; then
            BIN_INSTALLED=0
        elif rm -rf "$BIN_PATH"; then
            BIN_INSTALLED=0
        else
            printf 'warning: failed to remove the unsuccessful atomic launcher: %s\n' "$BIN_PATH" >&2
            rollback_incomplete=1
        fi
    fi
    if [ "$BIN_BACKED_UP" -eq 1 ]; then
        if path_exists "$BIN_BACKUP" && ! path_exists "$BIN_PATH"; then
            if mv "$BIN_BACKUP" "$BIN_PATH"; then
                BIN_BACKED_UP=0
            else
                printf 'warning: failed to restore the previous atomic launcher: %s\n' "$BIN_PATH" >&2
                rollback_incomplete=1
            fi
        elif ! path_exists "$BIN_BACKUP" && path_exists "$BIN_PATH"; then
            BIN_BACKED_UP=0
        else
            printf 'warning: previous atomic launcher restore remains incomplete: %s\n' "$BIN_PATH" >&2
            rollback_incomplete=1
        fi
    fi

    # `current` is pointed back with one rename. When the version it pointed at is being restored under the same
    # name, it points at the staged copy until that version is back.
    if [ "$CURRENT_SWITCHED" -eq 1 ]; then
        if [ -z "$PREVIOUS_CURRENT_TARGET" ]; then
            if rm -f "$CURRENT_PATH"; then
                CURRENT_SWITCHED=0
            else
                printf 'warning: failed to remove the unsuccessful current pointer: %s\n' "$CURRENT_PATH" >&2
                rollback_incomplete=1
            fi
        elif [ "$PREVIOUS_CURRENT_TARGET" = "versions/${VERSION_PATH##*/}" ] &&
            { [ "$VERSION_INSTALLED" -eq 1 ] || [ "$VERSION_BACKED_UP" -eq 1 ]; }; then
            if [ -n "$VERSION_STAGE" ] && [ -d "$VERSION_STAGE" ]; then
                switch_current "versions/${VERSION_STAGE##*/}" ||
                    { printf 'warning: failed to repoint the current pointer: %s\n' "$CURRENT_PATH" >&2; rollback_incomplete=1; }
            fi
        elif switch_current "$PREVIOUS_CURRENT_TARGET"; then
            CURRENT_SWITCHED=0
        else
            printf 'warning: failed to restore the previous current pointer: %s\n' "$CURRENT_PATH" >&2
            rollback_incomplete=1
        fi
    fi
    if [ "$CURRENT_INSTALLED" -eq 1 ]; then
        if ! path_exists "$CURRENT_PATH"; then
            CURRENT_INSTALLED=0
        elif rm -rf "$CURRENT_PATH"; then
            CURRENT_INSTALLED=0
        else
            printf 'warning: failed to remove the unsuccessful current pointer: %s\n' "$CURRENT_PATH" >&2
            rollback_incomplete=1
        fi
    fi
    if [ "$CURRENT_BACKED_UP" -eq 1 ]; then
        if path_exists "$CURRENT_BACKUP" && ! path_exists "$CURRENT_PATH"; then
            if mv "$CURRENT_BACKUP" "$CURRENT_PATH"; then
                CURRENT_BACKED_UP=0
            else
                printf 'warning: failed to restore the previous current pointer: %s\n' "$CURRENT_PATH" >&2
                rollback_incomplete=1
            fi
        elif ! path_exists "$CURRENT_BACKUP" && path_exists "$CURRENT_PATH"; then
            CURRENT_BACKED_UP=0
        else
            printf 'warning: previous current pointer restore remains incomplete: %s\n' "$CURRENT_PATH" >&2
            rollback_incomplete=1
        fi
    fi

    if [ "$VERSION_INSTALLED" -eq 1 ]; then
        if ! path_exists "$VERSION_PATH"; then
            VERSION_INSTALLED=0
        elif rm -rf "$VERSION_PATH"; then
            VERSION_INSTALLED=0
        else
            printf 'warning: failed to remove the unsuccessful version: %s\n' "$VERSION_PATH" >&2
            rollback_incomplete=1
        fi
    fi
    if [ "$VERSION_BACKED_UP" -eq 1 ]; then
        if path_exists "$VERSION_BACKUP" && ! path_exists "$VERSION_PATH"; then
            if mv "$VERSION_BACKUP" "$VERSION_PATH"; then
                VERSION_BACKED_UP=0
            else
                printf 'warning: failed to restore the previous version: %s\n' "$VERSION_PATH" >&2
                rollback_incomplete=1
            fi
        elif ! path_exists "$VERSION_BACKUP" && path_exists "$VERSION_PATH"; then
            VERSION_BACKED_UP=0
        else
            printf 'warning: previous version restore remains incomplete: %s\n' "$VERSION_PATH" >&2
            rollback_incomplete=1
        fi
    fi
    if [ "$CURRENT_SWITCHED" -eq 1 ] && [ "$VERSION_INSTALLED" -eq 0 ] && [ "$VERSION_BACKED_UP" -eq 0 ]; then
        if switch_current "$PREVIOUS_CURRENT_TARGET"; then
            CURRENT_SWITCHED=0
        else
            printf 'warning: failed to restore the previous current pointer: %s\n' "$CURRENT_PATH" >&2
            rollback_incomplete=1
        fi
    fi
}

cleanup() {
    cleanup_status=$(($1 % 256))
    set +e

    # Bash 3.2 in sh mode can report zero to the EXIT trap after a parse error.
    # Success is only possible after switching releases or verifying a healthy install.
    if [ "$cleanup_status" -eq 0 ] && [ "$INSTALL_COMMITTED" -ne 1 ]; then
        cleanup_status=1
    fi

    # Background jobs of a non-interactive shell ignore SIGINT, so Ctrl-C only
    # reaches the downloader through this explicit kill.
    if [ -n "$DOWNLOAD_PID" ]; then
        kill "$DOWNLOAD_PID" 2>/dev/null
        wait "$DOWNLOAD_PID" 2>/dev/null
        DOWNLOAD_PID=
    fi
    if [ "$CURSOR_HIDDEN" -eq 1 ]; then
        printf '\n\033[?25h'
        CURSOR_HIDDEN=0
    fi

    if [ "$INSTALL_COMMITTED" -ne 1 ]; then
        rollback_attempt=0
        rollback_incomplete=1
        while [ "$rollback_attempt" -lt "$ROLLBACK_RETRY_LIMIT" ] && [ "$rollback_incomplete" -eq 1 ]; do
            rollback_attempt=$((rollback_attempt + 1))
            rollback_once
        done
        if [ "$rollback_incomplete" -eq 1 ]; then
            printf 'warning: installation rollback remains incomplete after %s attempts; backups were retained for recovery.\n' "$ROLLBACK_RETRY_LIMIT" >&2
        fi

        if [ -n "$BIN_NEXT" ] && path_exists "$BIN_NEXT"; then
            rm -rf "$BIN_NEXT" || printf 'warning: failed to remove temporary launcher: %s\n' "$BIN_NEXT" >&2
        fi
        if [ -n "$CURRENT_NEXT" ] && path_exists "$CURRENT_NEXT"; then
            rm -rf "$CURRENT_NEXT" || printf 'warning: failed to remove temporary current pointer: %s\n' "$CURRENT_NEXT" >&2
        fi
        # shellcheck disable=SC3013 # -ef: never remove the copy `current` still resolves to
        if [ -n "$VERSION_STAGE" ] && path_exists "$VERSION_STAGE" && ! [ "$CURRENT_PATH" -ef "$VERSION_STAGE" ]; then
            rm -rf "$VERSION_STAGE" || printf 'warning: failed to remove staged version: %s\n' "$VERSION_STAGE" >&2
        fi
        if [ -n "$VERSION_COPY" ] && path_exists "$VERSION_COPY"; then
            rm -rf "$VERSION_COPY" || printf 'warning: failed to remove copied version: %s\n' "$VERSION_COPY" >&2
        fi
        release_install_lock

        if [ "$CREATED_BIN_DIR" -eq 1 ]; then
            remove_created_empty_path "$BIN_DIR" "$BIN_DIRECTORY_STOP"
        fi
        if [ "$CREATED_VERSIONS_DIR" -eq 1 ]; then
            rmdir "$VERSIONS_DIR" 2>/dev/null || :
        fi
        if [ "$CREATED_INSTALL_ROOT" -eq 1 ]; then
            remove_created_empty_path "$INSTALL_ROOT" "$INSTALL_DIRECTORY_STOP"
        fi
    fi

    release_install_lock
    rm -rf "$TEMP_DIR"
    trap - 0 HUP INT TERM
    exit "$cleanup_status"
}

trap 'cleanup "$?"' 0
trap 'exit 1' HUP INT TERM

prepare_api_auth() {
    [ -n "$TOKEN" ] || return 0
    if [ "$DOWNLOADER" = curl ]; then
        printf 'Authorization: Bearer %s\n' "$TOKEN" > "$API_AUTH_PATH"
    else
        wget_version=$(wget --version 2>/dev/null || :)
        case $wget_version in
            *'GNU Wget'*) ;;
            *) fail "authenticated GitHub API requests require curl or GNU Wget; this wget cannot protect the token" ;;
        esac
        printf 'header = Authorization: Bearer %s\n' "$TOKEN" > "$API_AUTH_PATH"
    fi
    chmod 600 "$API_AUTH_PATH"
}

clear_api_auth() {
    rm -f "$API_AUTH_PATH"
    unset TOKEN
}

# The status code of the first or last HTTP status line in a header dump (curl -D,
# wget -S): a line that starts with HTTP/ after its indentation, or BusyBox wget's
# "server returned error: HTTP/1.1 404 Not Found". Header values that merely contain
# HTTP/ (such as `Server: BaseHTTP/0.6`) are not status lines. The first status line is
# the answer of the requested address; the last is the answer after any redirects.
http_status_line() {
    status_which=$1
    picked_status=
    while IFS= read -r status_line || [ -n "$status_line" ]; do
        status_line=${status_line#"${status_line%%[! ]*}"}
        case $status_line in
            HTTP/*) status_rest=$status_line ;;
            *'server returned error: HTTP/'*) status_rest=HTTP/${status_line##*'server returned error: HTTP/'} ;;
            *) continue ;;
        esac
        status_rest=${status_rest#* }
        status_word=${status_rest%% *}
        status_word=${status_word%"$CARRIAGE_RETURN"}
        case $status_word in
            [123456789][0123456789][0123456789])
                picked_status=$status_word
                [ "$status_which" = first ] && break
                ;;
        esac
    done < "$2"
    printf '%s' "${picked_status:-000}"
}

last_http_status() {
    http_status_line last "$1"
}

first_http_status() {
    http_status_line first "$1"
}

file_text() {
    file_text_value=
    while IFS= read -r file_line || [ -n "$file_line" ]; do
        file_text_value=$file_text_value$file_line$NEWLINE
    done < "$1"
    printf '%s' "$file_text_value"
}

# Whether a rate-limited GitHub API response says so: GitHub answers 403 (or 429)
# with `x-ratelimit-remaining: 0` or a message naming the rate limit.
api_response_is_rate_limited() {
    case $API_STATUS in
        429) return 0 ;;
        403) ;;
        *) return 1 ;;
    esac
    if [ -f "$API_HEADERS_PATH" ]; then
        while IFS= read -r header_line || [ -n "$header_line" ]; do
            header_line=${header_line#"${header_line%%[! ]*}"}
            header_line=${header_line%"$CARRIAGE_RETURN"}
            case $header_line in
                [Xx]-[Rr][Aa][Tt][Ee][Ll][Ii][Mm][Ii][Tt]-[Rr][Ee][Mm][Aa][Ii][Nn][Ii][Nn][Gg]:*)
                    remaining=${header_line#*:}
                    remaining=${remaining# }
                    [ "$remaining" = 0 ] && return 0
                    ;;
            esac
        done < "$API_HEADERS_PATH"
    fi
    [ -f "$API_BODY_PATH" ] || return 1
    case $(file_text "$API_BODY_PATH") in
        *'rate limit'*|*'Rate limit'*|*'RATE LIMIT'*) return 0 ;;
    esac
    return 1
}

# GET a GitHub API URL: the body goes to API_BODY_PATH, the headers to API_HEADERS_PATH,
# and API_STATUS is the HTTP status (000 when no response arrived).
api_request() {
    api_url=$1
    rm -f "$API_BODY_PATH" "$API_HEADERS_PATH"
    : > "$API_HEADERS_PATH"
    if [ "$DOWNLOADER" = curl ]; then
        if [ -n "$TOKEN" ]; then
            API_STATUS=$(curl -sL -D "$API_HEADERS_PATH" -o "$API_BODY_PATH" -w '%{http_code}' \
                -H 'Accept: application/vnd.github+json' -H "@$API_AUTH_PATH" "$api_url" 2>/dev/null) || :
        else
            API_STATUS=$(curl -sL -D "$API_HEADERS_PATH" -o "$API_BODY_PATH" -w '%{http_code}' \
                -H 'Accept: application/vnd.github+json' "$api_url" 2>/dev/null) || :
        fi
        case $API_STATUS in
            [123456789][0123456789][0123456789]) ;;
            *) API_STATUS=000 ;;
        esac
    else
        if [ -n "$TOKEN" ]; then
            WGETRC="$API_AUTH_PATH" wget -q -S -O "$API_BODY_PATH" --header='Accept: application/vnd.github+json' \
                "$api_url" 2>"$API_HEADERS_PATH" || :
        else
            wget -q -S -O "$API_BODY_PATH" --header='Accept: application/vnd.github+json' \
                "$api_url" 2>"$API_HEADERS_PATH" || :
        fi
        API_STATUS=$(last_http_status "$API_HEADERS_PATH")
    fi
}

# Whether the requested release exists: github.com's own answer to a HEAD request for
# the release's SHA256SUMS, without following its redirect to the file storage. A 2xx
# or 3xx means found, 404 means missing (also for a tag with no published release),
# anything else or no answer unknown. github.com is not subject to the REST API's
# 60-requests-an-hour limit for unauthenticated clients.
release_page_status() {
    release_probe_url=$GITHUB_WEB/$REPOSITORY/releases/download/$1/$CHECKSUM_FILE
    if [ "$DOWNLOADER" = curl ]; then
        release_probe_code=$(curl -sI -o /dev/null -w '%{http_code}' "$release_probe_url" 2>/dev/null) || :
    else
        release_probe_headers=$TEMP_DIR/release-probe-headers
        : > "$release_probe_headers"
        case $(wget --version 2>/dev/null || :) in
            *'GNU Wget'*)
                wget -S --spider --max-redirect=0 "$release_probe_url" > /dev/null 2>"$release_probe_headers" || :
                ;;
            *)
                # BusyBox wget always follows redirects: read only github.com's own first
                # answer, then stop it, so the file storage it redirects to is never awaited.
                wget -S --spider "$release_probe_url" > /dev/null 2>"$release_probe_headers" &
                release_probe_pid=$!
                if sleep 0.1 2>/dev/null; then
                    release_probe_step=0.1
                    release_probe_steps=$((RELEASE_PROBE_TIMEOUT_SECONDS * 10))
                else
                    release_probe_step=1
                    release_probe_steps=$RELEASE_PROBE_TIMEOUT_SECONDS
                fi
                while kill -0 "$release_probe_pid" 2>/dev/null &&
                    [ "$(first_http_status "$release_probe_headers")" = 000 ] &&
                    [ "$release_probe_steps" -gt 0 ]; do
                    sleep "$release_probe_step"
                    release_probe_steps=$((release_probe_steps - 1))
                done
                kill "$release_probe_pid" 2>/dev/null || :
                wait "$release_probe_pid" 2>/dev/null || :
                ;;
        esac
        release_probe_code=$(first_http_status "$release_probe_headers")
        rm -f "$release_probe_headers"
    fi
    case $release_probe_code in
        [23][0123456789][0123456789]) printf 'found' ;;
        404) printf 'missing' ;;
        *) printf 'unknown' ;;
    esac
}

download_file() {
    download_url=$1
    download_destination=$2
    if [ "$DOWNLOADER" = curl ]; then
        curl -fsSL -o "$download_destination" "$download_url"
    else
        wget -q -O "$download_destination" "$download_url"
    fi
}

# Background form of download_file: exec replaces the subshell so $! is the
# downloader itself and cleanup can kill it directly.
exec_download_file() {
    download_url=$1
    download_destination=$2
    if [ "$DOWNLOADER" = curl ]; then
        exec curl -fsSL -o "$download_destination" "$download_url"
    else
        exec wget -q -O "$download_destination" "$download_url"
    fi
}

# Print the Content-Length of a URL, taking the last header of the final
# response, or nothing when the size is unknown.
content_length_of() {
    length_url=$1
    length_headers=$TEMP_DIR/asset-headers
    if [ "$DOWNLOADER" = curl ]; then
        curl -fsIL -o "$length_headers" "$length_url" 2>/dev/null || return 0
    else
        wget -S --spider "$length_url" > /dev/null 2>"$length_headers" || return 0
    fi
    length_value=
    while IFS= read -r header_line || [ -n "$header_line" ]; do
        header_line=${header_line#"${header_line%%[! ]*}"}
        case $header_line in
            [Cc][Oo][Nn][Tt][Ee][Nn][Tt]-[Ll][Ee][Nn][Gg][Tt][Hh]:*)
                header_value=${header_line#*:}
                header_value=${header_value%"$CARRIAGE_RETURN"}
                header_value=${header_value#"${header_value%%[! ]*}"}
                header_value=${header_value%"${header_value##*[! ]}"}
                case $header_value in
                    ''|*[!0123456789]*) ;;
                    *) length_value=$header_value ;;
                esac
                ;;
        esac
    done < "$length_headers"
    rm -f "$length_headers"
    printf '%s' "$length_value"
}

file_size_of() {
    if [ -f "$1" ]; then
        size_value=$(wc -c < "$1")
        printf '%s' "$((size_value + 0))"
    else
        printf 0
    fi
}

# Whole MB with one decimal, computed in KiB so 32-bit arithmetic cannot overflow.
megabytes_of() {
    # shellcheck disable=SC2017 # divide first so bytes * 10 cannot overflow 32-bit shells
    megabyte_tenths=$(($1 / 1024 * 10 / 1024))
    printf '%s.%s' "$((megabyte_tenths / 10))" "$((megabyte_tenths % 10))"
}

render_progress_bar() {
    bar_done=$1
    bar_total=$2
    if [ "$bar_total" -gt 0 ]; then
        if [ "$bar_total" -ge 1048576 ]; then
            # shellcheck disable=SC2017 # divide first so bytes * 100 cannot overflow 32-bit shells
            bar_percent=$((bar_done / 1024 * 100 / (bar_total / 1024)))
        else
            bar_percent=$((bar_done * 100 / bar_total))
        fi
    else
        bar_percent=0
    fi
    [ "$bar_percent" -le 100 ] || bar_percent=100
    bar_filled=$((bar_percent * PROGRESS_WIDTH / 100))
    bar_text=
    bar_index=0
    while [ "$bar_index" -lt "$bar_filled" ]; do
        bar_text=$bar_text$PROGRESS_FILLED
        bar_index=$((bar_index + 1))
    done
    while [ "$bar_index" -lt "$PROGRESS_WIDTH" ]; do
        bar_text=$bar_text$PROGRESS_EMPTY
        bar_index=$((bar_index + 1))
    done
    printf '\r%s%s%s %3d%%  %s / %s MB' "$ACCENT" "$bar_text" "$RESET" "$bar_percent" \
        "$(megabytes_of "$bar_done")" "$(megabytes_of "$bar_total")"
}

render_progress_spinner() {
    case $(($2 % 4)) in
        0) spinner_frame='|' ;;
        1) spinner_frame=/ ;;
        2) spinner_frame=- ;;
        *) spinner_frame=\\ ;;
    esac
    printf '\r%s%s%s %sDownloading%s %s  %s MB' "$ACCENT" "$spinner_frame" "$RESET" "$MUTED" "$RESET" \
        "$ASSET_NAME" "$(megabytes_of "$1")"
}

# Download the release archive, drawing a live progress line on a terminal and
# a single "Downloading ... done" line otherwise. Returns the downloader status.
download_archive() {
    archive_url=$1
    archive_destination=$2
    archive_total=$(content_length_of "$archive_url")
    archive_total=${archive_total:-0}

    if [ "$OUTPUT_MODE" != tty ] || ! command -v wc >/dev/null 2>&1 || ! command -v sleep >/dev/null 2>&1; then
        if [ "$archive_total" -gt 0 ]; then
            printf '%sDownloading%s %s %s(%s MB) ...%s ' "$MUTED" "$RESET" "$ASSET_NAME" "$MUTED" \
                "$(megabytes_of "$archive_total")" "$RESET"
        else
            printf '%sDownloading%s %s %s...%s ' "$MUTED" "$RESET" "$ASSET_NAME" "$MUTED" "$RESET"
        fi
        archive_status=0
        download_file "$archive_url" "$archive_destination" || archive_status=$?
        if [ "$archive_status" -eq 0 ]; then
            printf '%sdone%s\n' "$MUTED" "$RESET"
        else
            printf '\n'
        fi
        return "$archive_status"
    fi

    if sleep 0.1 2>/dev/null; then
        poll_interval=0.1
    else
        poll_interval=1
    fi
    if [ "$CALLER_UTF8" -eq 1 ]; then
        PROGRESS_FILLED=■
        PROGRESS_EMPTY=･
    else
        PROGRESS_FILLED='#'
        PROGRESS_EMPTY=-
    fi

    : > "$archive_destination"
    printf '\033[?25l'
    CURSOR_HIDDEN=1
    exec_download_file "$archive_url" "$archive_destination" &
    DOWNLOAD_PID=$!
    spinner_tick=0
    while kill -0 "$DOWNLOAD_PID" 2>/dev/null; do
        archive_done=$(file_size_of "$archive_destination")
        if [ "$archive_total" -gt 0 ]; then
            render_progress_bar "$archive_done" "$archive_total"
        else
            render_progress_spinner "$archive_done" "$spinner_tick"
            spinner_tick=$((spinner_tick + 1))
        fi
        sleep "$poll_interval"
    done
    archive_status=0
    wait "$DOWNLOAD_PID" || archive_status=$?
    DOWNLOAD_PID=

    if [ "$archive_status" -eq 0 ]; then
        archive_done=$(file_size_of "$archive_destination")
        if [ "$archive_total" -gt 0 ]; then
            render_progress_bar "$archive_done" "$archive_done"
        else
            printf '\r%sDownloaded%s %s %s MB' "$MUTED" "$RESET" "$ASSET_NAME" "$(megabytes_of "$archive_done")"
        fi
    fi
    printf '\n\033[?25h'
    CURSOR_HIDDEN=0
    return "$archive_status"
}

tag_from_release_url() {
    release_url=$1
    case $release_url in
        */releases/tag/*)
            resolved_url_tag=${release_url##*/releases/tag/}
            resolved_url_tag=${resolved_url_tag%%\?*}
            resolved_url_tag=${resolved_url_tag%%\#*}
            [ -n "$resolved_url_tag" ] || return 1
            percent_decode "$resolved_url_tag"
            ;;
        *) return 1 ;;
    esac
}

resolve_redirect_tag() {
    latest_url=$GITHUB_WEB/$REPOSITORY/releases/latest
    if [ "$DOWNLOADER" = curl ]; then
        if latest_effective_url=$(curl -fsSIL -o /dev/null -w '%{url_effective}' "$latest_url" 2>/dev/null); then
            tag_from_release_url "$latest_effective_url"
            return
        fi
        return 1
    fi

    latest_headers=$TEMP_DIR/latest-headers
    if ! wget -S --spider "$latest_url" > /dev/null 2>"$latest_headers"; then
        return 1
    fi
    latest_location=
    while IFS= read -r header_line || [ -n "$header_line" ]; do
        case $header_line in
            *Location:*|*location:*)
                header_value=${header_line#*:}
                for header_word in $header_value; do
                    latest_location=$header_word
                    break
                done
                ;;
        esac
    done < "$latest_headers"
    [ -n "$latest_location" ] || return 1
    tag_from_release_url "$latest_location"
}

is_release_number() {
    case $1 in
        ''|*[!0123456789]*) return 1 ;;
        0|[123456789]*) return 0 ;;
        *) return 1 ;;
    esac
}

is_atomic_release_tag() {
    release_version=$1
    case $release_version in
        *-alpha.*)
            release_revision=${release_version##*-alpha.}
            release_core=${release_version%-alpha.*}
            is_release_number "$release_revision" || return 1
            [ "$release_revision" != 0 ] || return 1
            ;;
        *-*) return 1 ;;
        *) release_core=$release_version ;;
    esac

    release_ifs=$IFS
    IFS=.
    set -- $release_core
    IFS=$release_ifs
    [ "$#" -eq 3 ] || return 1
    is_release_number "$1" && is_release_number "$2" && is_release_number "$3"
}

# 0.9.42 is the first release whose `atomic intercom` is a subcommand: an older one reads
# `intercom upgrade` as a prompt for the model.
release_has_intercom_command() {
    release_core=${1%%-*}
    release_ifs=$IFS
    IFS=.
    set -- $release_core
    IFS=$release_ifs
    [ "$1" -gt 0 ] || [ "$2" -gt 9 ] || { [ "$2" -eq 9 ] && [ "$3" -ge 42 ]; }
}

# Whether the installed launcher lists `atomic intercom upgrade` in its Intercom help. Both
# the probe and the upgrade read no input: under `curl ... | sh` the rest of this script is
# their standard input.
installed_has_intercom_upgrade() {
    intercom_help=$("$BIN_PATH" intercom --help </dev/null 2>/dev/null) || return 1
    case "$NEWLINE$intercom_help$NEWLINE" in
        *"${NEWLINE}  atomic intercom upgrade${NEWLINE}"*) return 0 ;;
    esac
    return 1
}

parse_release_tag() {
    release_json=$1
    case $release_json in
        *\"tag_name\"*) release_json_tail=${release_json#*\"tag_name\"} ;;
        *) return 1 ;;
    esac

    release_tab=$(printf '\t_')
    release_tab=${release_tab%_}
    release_line_feed=$(printf '\n_')
    release_line_feed=${release_line_feed%_}
    release_carriage_return=$(printf '\r_')
    release_carriage_return=${release_carriage_return%_}
    while [ -n "$release_json_tail" ]; do
        release_character=${release_json_tail%"${release_json_tail#?}"}
        case $release_character in
            ' '|"$release_tab"|"$release_line_feed"|"$release_carriage_return")
                release_json_tail=${release_json_tail#?}
                ;;
            *) break ;;
        esac
    done
    case $release_json_tail in
        :*) release_json_tail=${release_json_tail#?} ;;
        *) return 1 ;;
    esac
    while [ -n "$release_json_tail" ]; do
        release_character=${release_json_tail%"${release_json_tail#?}"}
        case $release_character in
            ' '|"$release_tab"|"$release_line_feed"|"$release_carriage_return")
                release_json_tail=${release_json_tail#?}
                ;;
            *) break ;;
        esac
    done
    case $release_json_tail in
        \"*) release_json_tail=${release_json_tail#?} ;;
        *) return 1 ;;
    esac
    case $release_json_tail in
        *\"*) parsed_release_tag=${release_json_tail%%\"*} ;;
        *) return 1 ;;
    esac
    is_atomic_release_tag "$parsed_release_tag" || return 1
    printf '%s\n' "$parsed_release_tag"
}

shell_quote() {
    shell_quote_input=$1
    printf '%s' "'"
    while [ -n "$shell_quote_input" ]; do
        shell_quote_character=${shell_quote_input%"${shell_quote_input#?}"}
        shell_quote_input=${shell_quote_input#?}
        case $shell_quote_character in
            "'") printf '%s' "'\\''" ;;
            *) printf '%s' "$shell_quote_character" ;;
        esac
    done
    printf '%s' "'"
}

# Collapse $HOME to ~ for display on a terminal; plain mode prints full paths.
display_path() {
    if [ "$OUTPUT_MODE" = tty ] && [ -n "${HOME:-}" ]; then
        case $1 in
            "$HOME") printf '~' ;;
            "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;;
            *) printf '%s' "$1" ;;
        esac
    else
        printf '%s' "$1"
    fi
}

print_banner() {
    printf '\n%s' "$ACCENT"
    printf '%s\n' \
        '  ██████▙                  ▟██████' \
        '   ██████▙                ▟██████' \
        '    ██████▙              ▟██████' \
        '     ██████▙            ▟██████' \
        '      ████████████████████████' \
        '       ██████▛        ▜██████' \
        '        ██████▛      ▜██████' \
        '         ██████▛    ▜██████' \
        '          ██████▛  ▜██████' \
        '            ████████████'
    printf '%s\n' "$RESET"
}

print_install_summary() {
    printf '%sInstalled to%s ' "$MUTED" "$RESET"
    display_path "$BIN_PATH"
    printf '\n'
    if [ "$OUTPUT_MODE" = tty ]; then
        if [ "$CALLER_UTF8" -eq 1 ]; then
            print_banner
        else
            printf '\n'
        fi
        printf 'To start:\n\n'
        printf 'cd <project>  %s# Open directory%s\n' "$MUTED" "$RESET"
        printf 'atomic        %s# Run command%s\n\n' "$MUTED" "$RESET"
    fi

    case ${SHELL:-} in
        */zsh|zsh) SHELL_KIND=zsh ;;
        */bash|bash) SHELL_KIND=bash ;;
        */fish|fish) SHELL_KIND=fish ;;
        *) SHELL_KIND= ;;
    esac
    # shellcheck disable=SC2088 # the hint names the file for a human, so ~ stays literal
    case $SHELL_KIND in
        zsh) SHELL_RC='~/.zshrc' ;;
        bash) SHELL_RC='~/.bashrc' ;;
        fish) SHELL_RC='~/.config/fish/config.fish' ;;
        *) SHELL_RC='~/.profile' ;;
    esac

    case $BIN_DIR in
        *:*)
            printf '%s\n' "ATOMIC_BIN_DIR contains ':' and cannot be represented as one POSIX PATH entry."
            printf 'Run Atomic directly: '
            shell_quote "$BIN_PATH"
            printf '\n'
            printf '%s\n' "Choose a colon-free ATOMIC_BIN_DIR to add Atomic to PATH."
            [ "$OUTPUT_MODE" != tty ] || printf '\n'
            ;;
        *)
            case :${PATH:-}: in
                *:"$BIN_DIR":*) ;;
                *)
                    printf '%sAdd%s ' "$MUTED" "$RESET"
                    display_path "$BIN_DIR"
                    printf ' %sto PATH for this shell:%s\n' "$MUTED" "$RESET"
                    if [ "$SHELL_KIND" = fish ]; then
                        printf '  fish_add_path '
                        shell_quote "$BIN_DIR"
                        printf '\n'
                    else
                        printf '  export PATH='
                        shell_quote "$BIN_DIR"
                        printf ':"$PATH"\n'
                    fi
                    if [ "$OUTPUT_MODE" = tty ]; then
                        printf '%sAdd that line to %s to make it permanent.%s\n\n' "$MUTED" "$SHELL_RC" "$RESET"
                    fi
                    ;;
            esac
            ;;
    esac

    printf '%sFor more information visit%s %s\n' "$MUTED" "$RESET" "$DOCS_URL"
}

# Only one installer works on an install root at a time: the lock is taken before the installed version is read
# and held until exit, and a lock whose installer was killed is taken over.
INSTALL_LOCK_TIMEOUT=${ATOMIC_INSTALL_LOCK_TIMEOUT:-1800}
case $INSTALL_LOCK_TIMEOUT in
    ''|*[!0123456789]*) fail "ATOMIC_INSTALL_LOCK_TIMEOUT must be a whole number of seconds" ;;
esac
INSTALL_DIRECTORY_STOP=$(nearest_existing_directory "$INSTALL_ROOT" && printf '_') ||
    fail "unable to find an existing parent for ATOMIC_INSTALL_DIR: $INSTALL_ROOT"
INSTALL_DIRECTORY_STOP=${INSTALL_DIRECTORY_STOP%_}
if [ ! -d "$INSTALL_ROOT" ]; then
    (umask "$ORIGINAL_UMASK" && mkdir -p "$INSTALL_ROOT") ||
        fail "unable to create ATOMIC_INSTALL_DIR: $INSTALL_ROOT"
    CREATED_INSTALL_ROOT=1
fi
acquire_install_lock
if [ -n "$UPDATE_ARCHIVE" ]; then
    # shellcheck disable=SC3013 # -ef compares the physical launchers
    [ -L "$INSTALL_ROOT/current" ] && [ "$INSTALL_ROOT/current/atomic" -ef "$UPDATE_FROM" ] ||
        fail "the active installation changed; rerun atomic update with the active launcher"
else
    sweep_install_leftovers
fi

# Read the installed version from where `current` points rather than executing
# the existing binary: a hung or broken install is exactly what a rerun repairs,
# so this informational probe must never block the download and promotion.
INSTALLED_VERSION=
if [ -L "$INSTALL_ROOT/current" ] && [ -d "$INSTALL_ROOT/current" ]; then
    # shellcheck disable=SC1007 # CDPATH= clears the search path for this cd only
    installed_physical=$(CDPATH= cd -P "$INSTALL_ROOT/current" 2>/dev/null && pwd && printf '_') || installed_physical=
    installed_physical=${installed_physical%_}
    installed_physical=${installed_physical%"$NEWLINE"}
    case $installed_physical in
        */versions/*)
            installed_encoded=${installed_physical##*/}
            installed_encoded=${installed_encoded%.atomic-update-*}
            if INSTALLED_VERSION=$(percent_decode "$installed_encoded") &&
                is_atomic_release_tag "$INSTALLED_VERSION"; then
                :
            else
                INSTALLED_VERSION=
            fi
            ;;
    esac
    installed_physical=
    installed_encoded=
fi
installed_payload_is_complete() {
    for required_file in package.json app.js native-modifiers.js native-module-path.js native-platform.js; do
        [ -f "$INSTALL_ROOT/current/$required_file" ] || return 1
    done
    for required_directory in builtin node_modules; do
        [ -d "$INSTALL_ROOT/current/$required_directory" ] || return 1
    done
}

# Whether the installed launcher matches the hash recorded at install time. Fails when the
# record is missing (an install from an older installer) or the launcher changed since.
installed_launcher_matches_record() {
    [ -f "$INSTALL_ROOT/current/$LAUNCHER_RECORD" ] || return 1
    recorded_sha256=
    IFS= read -r recorded_sha256 < "$INSTALL_ROOT/current/$LAUNCHER_RECORD" || [ -n "$recorded_sha256" ] || return 1
    case $recorded_sha256 in
        *[!0123456789abcdef]*|'') return 1 ;;
    esac
    [ "${#recorded_sha256}" -eq 64 ] || return 1
    installed_sha256=$(sha256_of "$INSTALL_ROOT/current/atomic") || return 1
    [ "$installed_sha256" = "$recorded_sha256" ]
}

# A healthy install: a non-empty launcher that the bin link and `current` reach, the
# complete payload, and, when the install recorded the launcher's hash, a launcher that
# still matches it.
installed_launcher_is_healthy() {
    # One answer per run and release: the launcher hash is read once, not again for the skip.
    if [ "${INSTALLED_HEALTH_TAG-}" = "$RELEASE_TAG_ENCODED" ] && [ -n "${INSTALLED_HEALTH:-}" ]; then
        [ "$INSTALLED_HEALTH" = healthy ]
        return
    fi
    INSTALLED_HEALTH_TAG=$RELEASE_TAG_ENCODED
    INSTALLED_HEALTH=unhealthy
    installed_launcher_check_health || return 1
    INSTALLED_HEALTH=healthy
}

installed_launcher_check_health() {
    [ -f "$INSTALL_ROOT/current/atomic" ] && [ -x "$INSTALL_ROOT/current/atomic" ] || return 1
    [ -s "$INSTALL_ROOT/current/atomic" ] || return 1
    [ -L "$BIN_PATH" ] || return 1
    # shellcheck disable=SC3013 # -ef is the only way to compare symlink targets without readlink
    [ "$BIN_PATH" -ef "$INSTALL_ROOT/current/atomic" ] || return 1
    # shellcheck disable=SC3013 # -ef compares the physical directories, so a symlinked install root still matches
    [ "$INSTALL_ROOT/current" -ef "$INSTALL_ROOT/versions/$RELEASE_TAG_ENCODED" ] || return 1
    installed_payload_is_complete || return 1
    if [ -f "$INSTALL_ROOT/current/$LAUNCHER_RECORD" ]; then
        installed_launcher_matches_record || return 1
    fi
}

# A healthy install whose launcher hash was recorded and still matches: it can be kept
# without asking GitHub anything. An install without the record resolves over the network.
installed_launcher_is_verified() {
    [ -f "$INSTALL_ROOT/current/$LAUNCHER_RECORD" ] && installed_launcher_is_healthy
}

TAGS_API=$GITHUB_API/repos/$REPOSITORY/releases/tags
RELEASE_TAG=
RELEASE_TAG_ENCODED=
API_URL=
if [ -n "$REQUESTED_REF" ]; then
    is_atomic_release_tag "$REQUESTED_REF" ||
        fail "unsupported release tag: expected MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-alpha.REVISION"
    REQUESTED_REF_ENCODED=$(percent_encode "$REQUESTED_REF")
    RELEASE_TAG_ENCODED=$REQUESTED_REF_ENCODED
fi
if [ -n "$UPDATE_ARCHIVE" ]; then
    RELEASE_TAG=$REQUESTED_REF
elif [ -n "$REQUESTED_REF" ] && [ "$FORCE_INSTALL" -eq 0 ] && [ "$INSTALLED_VERSION" = "$REQUESTED_REF" ] &&
    installed_launcher_is_verified; then
    # The pinned release is already installed and healthy: it needs no network request.
    RELEASE_TAG=$REQUESTED_REF
elif [ -n "$REQUESTED_REF" ]; then
    # An exact tag is confirmed on github.com by its release's SHA256SUMS; the REST API, limited to 60 requests an
    # hour per address without a token, is asked only when github.com cannot tell.
    case $(release_page_status "$REQUESTED_REF_ENCODED") in
        found) RELEASE_TAG=$REQUESTED_REF ;;
        missing) fail "release $REQUESTED_REF not found" ;;
        *) API_URL=$TAGS_API/$REQUESTED_REF_ENCODED ;;
    esac
else
    REDIRECT_TAG=
    if REDIRECT_TAG=$(resolve_redirect_tag); then
        is_atomic_release_tag "$REDIRECT_TAG" ||
            fail "latest release redirect returned an unsupported Atomic release tag"
        RELEASE_TAG=$REDIRECT_TAG
    else
        API_URL=$GITHUB_API/repos/$REPOSITORY/releases/latest
    fi
fi

if [ -z "$RELEASE_TAG" ]; then
    prepare_api_auth
    api_request "$API_URL"
    case $API_STATUS in
        200) RELEASE_JSON=$(file_text "$API_BODY_PATH") ;;
        404)
            if [ -n "$REQUESTED_REF" ]; then
                fail "release $REQUESTED_REF not found"
            fi
            fail "failed to resolve the GitHub release: no published release found"
            ;;
        *)
            if api_response_is_rate_limited; then
                if [ -n "$TOKEN" ]; then
                    fail "failed to resolve the GitHub release: GitHub's API rate limit was reached for this token; try again later"
                fi
                fail "failed to resolve the GitHub release: GitHub's API rate limit was reached for this network. Set GITHUB_TOKEN (for example GITHUB_TOKEN=\$(gh auth token)) or try again later"
            fi
            if [ "$API_STATUS" = 000 ]; then
                fail "failed to resolve the GitHub release: no response from the GitHub API"
            fi
            if [ "$API_STATUS" = 403 ]; then
                fail "failed to resolve the GitHub release: GitHub refused the API request (HTTP 403), usually its API rate limit for this network. Set GITHUB_TOKEN (for example GITHUB_TOKEN=\$(gh auth token)) or try again later"
            fi
            fail "failed to resolve the GitHub release (HTTP $API_STATUS)"
            ;;
    esac
    rm -f "$API_BODY_PATH" "$API_HEADERS_PATH"
    if ! RELEASE_TAG=$(parse_release_tag "$RELEASE_JSON"); then
        fail "GitHub release response did not contain a valid tag_name"
    fi
    if [ -n "$REQUESTED_REF" ] && [ "$RELEASE_TAG" != "$REQUESTED_REF" ]; then
        fail "GitHub returned release $RELEASE_TAG for requested tag $REQUESTED_REF"
    fi
fi
clear_api_auth
RELEASE_TAG_ENCODED=$(percent_encode "$RELEASE_TAG")
case $RELEASE_TAG_ENCODED in
    ''|.|..) fail "release tag cannot be used as a version directory: $RELEASE_TAG" ;;
esac

PLATFORM_LABEL=${ASSET_NAME#atomic-}
PLATFORM_LABEL=${PLATFORM_LABEL%.tar.gz}
printf '%sInstalling atomic version:%s %s (%s)\n' "$MUTED" "$RESET" "$RELEASE_TAG" "$PLATFORM_LABEL"

if [ -z "$UPDATE_ARCHIVE" ] && [ -n "$INSTALLED_VERSION" ]; then
    if [ "$INSTALLED_VERSION" = "$RELEASE_TAG" ] && [ "$FORCE_INSTALL" -eq 0 ] && installed_launcher_is_healthy; then
        printf '%satomic %s is already installed; skipping download (use --force to reinstall)%s\n' \
            "$MUTED" "$RELEASE_TAG" "$RESET"
        print_install_summary
        INSTALL_COMMITTED=1
        exit 0
    fi
    if [ "$INSTALLED_VERSION" = "$RELEASE_TAG" ]; then
        printf '%sVersion%s %s %salready installed%s\n' "$MUTED" "$RESET" "$RELEASE_TAG" "$MUTED" "$RESET"
    else
        printf '%sInstalled version: %s%s\n' "$MUTED" "$INSTALLED_VERSION" "$RESET"
    fi
fi

# ATOMIC_RELEASE_BASE_URL only redirects the asset and SHA256SUMS downloads
# (testing only); tag resolution and checksum verification are unchanged.
RELEASE_BASE=${ATOMIC_RELEASE_BASE_URL:-$GITHUB_WEB/$REPOSITORY/releases/download/$RELEASE_TAG_ENCODED}
if [ -n "$UPDATE_ARCHIVE" ]; then
    [ "${UPDATE_ARCHIVE##*/}" = "$ASSET_NAME" ] || fail "verified release archive does not match this platform"
    ARCHIVE_PATH=$UPDATE_ARCHIVE
    CHECKSUM_PATH=${UPDATE_ARCHIVE%/*}/$CHECKSUM_FILE
else
    if ! download_archive "$RELEASE_BASE/$ASSET_NAME" "$ARCHIVE_PATH"; then
        fail "failed to download release asset: $ASSET_NAME"
    fi
    if ! download_file "$RELEASE_BASE/$CHECKSUM_FILE" "$CHECKSUM_PATH"; then
        fail "failed to download $CHECKSUM_FILE"
    fi
fi

EXPECTED_CHECKSUM=
CHECKSUM_MATCHES=0
while IFS= read -r checksum_line || [ -n "$checksum_line" ]; do
    set -- $checksum_line
    [ "$#" -ge 2 ] || continue
    checksum_value=$1
    checksum_name=$2
    case $checksum_name in
        \**) checksum_name=${checksum_name#\*} ;;
    esac
    if [ "$checksum_name" = "$ASSET_NAME" ]; then
        CHECKSUM_MATCHES=$((CHECKSUM_MATCHES + 1))
        [ "$#" -eq 2 ] || fail "$CHECKSUM_FILE row for $ASSET_NAME is malformed"
        [ "${#checksum_value}" -eq 64 ] || fail "$CHECKSUM_FILE row for $ASSET_NAME is malformed"
        case $checksum_value in
            *[!0123456789abcdef]*|'') fail "$CHECKSUM_FILE row for $ASSET_NAME is malformed" ;;
        esac
        EXPECTED_CHECKSUM=$checksum_value
    fi
done < "$CHECKSUM_PATH"
[ "$CHECKSUM_MATCHES" -eq 1 ] || fail "$CHECKSUM_FILE must contain exactly one row for $ASSET_NAME"

ACTUAL_CHECKSUM=$(sha256_of "$ARCHIVE_PATH") || fail "failed to hash $ASSET_NAME"
[ "$ACTUAL_CHECKSUM" = "$EXPECTED_CHECKSUM" ] || fail "checksum verification failed for $ASSET_NAME"

umask "$ORIGINAL_UMASK"
mkdir "$EXTRACT_ROOT"
if ! tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_ROOT"; then
    fail "failed to extract release asset: $ASSET_NAME"
fi
PAYLOAD_ROOT=$EXTRACT_ROOT/atomic
[ -d "$PAYLOAD_ROOT" ] || fail "release asset $ASSET_NAME does not contain the top-level atomic directory"
[ -f "$PAYLOAD_ROOT/atomic" ] || fail "release asset $ASSET_NAME does not contain atomic/atomic"
chmod +x "$PAYLOAD_ROOT/atomic"
if ! "$PAYLOAD_ROOT/atomic" --version >/dev/null; then
    fail "staged atomic --version check failed"
fi
# The launcher's hash, recorded beside it, lets a later run confirm the installed payload
# without the network (see installed_launcher_is_verified).
LAUNCHER_SHA256=$(sha256_of "$PAYLOAD_ROOT/atomic") || fail "failed to hash the staged atomic launcher"
printf '%s\n' "$LAUNCHER_SHA256" > "$PAYLOAD_ROOT/$LAUNCHER_RECORD" || fail "failed to record the launcher hash"
printf '%sVerified SHA256, extracted, and checked atomic --version%s\n' "$MUTED" "$RESET"

VERSIONS_DIR=$INSTALL_ROOT/versions
CURRENT_PATH=$INSTALL_ROOT/current

if [ -n "$UPDATE_ARCHIVE" ]; then
    [ -w "$INSTALL_ROOT" ] && [ -w "$VERSIONS_DIR" ] || fail "install directory is not writable: $INSTALL_ROOT"
    payload_is_complete "$PAYLOAD_ROOT" "$UPDATE_LAYOUT" || fail "verified release archive is missing required files"
    [ "$("$PAYLOAD_ROOT/atomic" --version)" = "$RELEASE_TAG" ] || fail "staged atomic version did not match $RELEASE_TAG"
    probe_mv_no_follow
    [ -n "$MV_NO_FOLLOW" ] || fail "this system's mv cannot switch the active release in one rename"
    VERSION_STAGE=$VERSIONS_DIR/.stage-$TRANSACTION_ID
    VERSION_PATH=$VERSIONS_DIR/$RELEASE_TAG_ENCODED
    if path_exists "$VERSION_PATH"; then
        # Never replace a payload that another process may still be using, even with --force.
        VERSION_PATH=$VERSION_PATH.atomic-update-$TRANSACTION_ID
    fi
    CURRENT_NEXT=$INSTALL_ROOT/.current-$TRANSACTION_ID
    mv "$PAYLOAD_ROOT" "$VERSION_STAGE" || fail "unable to stage the new release in $VERSIONS_DIR"
    mv "$VERSION_STAGE" "$VERSION_PATH" || fail "unable to install the new release in $VERSIONS_DIR"
    VERSION_STAGE=
    ln -s "versions/${VERSION_PATH##*/}" "$CURRENT_NEXT" || fail "unable to stage the active release pointer in $INSTALL_ROOT"
    holds_install_lock || fail "another atomic installer took over $INSTALL_ROOT; rerun atomic update"
    mv "$MV_NO_FOLLOW" "$CURRENT_NEXT" "$CURRENT_PATH" || fail "unable to switch the active release in $INSTALL_ROOT"
    INSTALL_COMMITTED=1
    BIN_PATH=$VERSION_PATH/atomic
    if release_has_intercom_command "$RELEASE_TAG" 2>/dev/null && installed_has_intercom_upgrade; then
        if ! "$BIN_PATH" intercom upgrade </dev/null; then
            printf 'warning: updated atomic, but "atomic intercom upgrade" failed; run it manually if new sessions do not start.\n' >&2
        fi
    fi
    exit 0
fi

BIN_DIRECTORY_STOP=$(nearest_existing_directory "$BIN_DIR" && printf '_') ||
    fail "unable to find an existing parent for ATOMIC_BIN_DIR: $BIN_DIR"
BIN_DIRECTORY_STOP=${BIN_DIRECTORY_STOP%_}

holds_install_lock || fail "another atomic installer took over $INSTALL_ROOT; rerun the installer"
if [ ! -d "$VERSIONS_DIR" ]; then
    mkdir -p "$VERSIONS_DIR"
    CREATED_VERSIONS_DIR=1
fi
if [ ! -d "$BIN_DIR" ]; then
    mkdir -p "$BIN_DIR"
    CREATED_BIN_DIR=1
fi

VERSION_PATH=$VERSIONS_DIR/$RELEASE_TAG_ENCODED
VERSION_STAGE=$VERSIONS_DIR/.stage-$TRANSACTION_ID
VERSION_COPY_PATH=$VERSIONS_DIR/.tmp-$TRANSACTION_ID
VERSION_BACKUP=$VERSIONS_DIR/.backup-$TRANSACTION_ID
CURRENT_NEXT=$INSTALL_ROOT/.current-$TRANSACTION_ID
CURRENT_BACKUP=$INSTALL_ROOT/.current-backup-$TRANSACTION_ID
BIN_NEXT=$BIN_DIR/.atomic-$TRANSACTION_ID
BIN_BACKUP=$BIN_DIR/.atomic-backup-$TRANSACTION_ID

probe_mv_no_follow
# What `current` points at now, as a target a rollback can point it back to.
PREVIOUS_CURRENT_TARGET=
if [ -L "$CURRENT_PATH" ]; then
    # shellcheck disable=SC1007 # CDPATH= clears the search path for this cd only
    previous_physical=$(CDPATH= cd -P "$CURRENT_PATH" 2>/dev/null && pwd && printf '_') || previous_physical=
    previous_physical=${previous_physical%_}
    previous_physical=${previous_physical%"$NEWLINE"}
    # shellcheck disable=SC1007
    versions_physical=$(CDPATH= cd -P "$VERSIONS_DIR" 2>/dev/null && pwd && printf '_') || versions_physical=
    versions_physical=${versions_physical%_}
    versions_physical=${versions_physical%"$NEWLINE"}
    if [ -n "$previous_physical" ] && [ -n "$versions_physical" ] &&
        [ "${previous_physical%/*}" = "$versions_physical" ]; then
        PREVIOUS_CURRENT_TARGET=versions/${previous_physical##*/}
    elif [ -n "$previous_physical" ]; then
        PREVIOUS_CURRENT_TARGET=$previous_physical
    else
        PREVIOUS_CURRENT_TARGET=$(link_target "$CURRENT_PATH" 2>/dev/null) || PREVIOUS_CURRENT_TARGET=
    fi
fi

mv "$PAYLOAD_ROOT" "$VERSION_STAGE"
PAYLOAD_ROOT=
# shellcheck disable=SC3013 # -ef compares the physical directories
if [ "$FORCE_INSTALL" -eq 0 ] && [ -d "$VERSION_PATH" ] && [ ! -L "$VERSION_PATH" ] && payload_is_complete "$VERSION_PATH" &&
    [ "$(sha256_of "$VERSION_PATH/atomic" 2>/dev/null)" = "$LAUNCHER_SHA256" ]; then
    # A complete copy of this version, with the release's verified launcher, is already installed: point `current`
    # at it and keep it. One installed before launcher hashes were recorded gets the record now.
    if [ ! -f "$VERSION_PATH/$LAUNCHER_RECORD" ]; then
        printf '%s\n' "$LAUNCHER_SHA256" > "$VERSION_PATH/$LAUNCHER_RECORD" || fail "failed to record the launcher hash"
    fi
    rm -rf "$VERSION_STAGE"
    VERSION_STAGE=
elif path_exists "$VERSION_PATH" && [ -n "$MV_NO_FOLLOW" ] && command -v cp >/dev/null 2>&1 &&
    [ "$CURRENT_PATH" -ef "$VERSION_PATH" ]; then
    # `current` points at the version being replaced: point it at the staged copy first, so it never resolves to a
    # missing or partial directory, and put a copy of the stage in place under the version's name.
    switch_current "versions/${VERSION_STAGE##*/}"
    VERSION_BACKED_UP=1
    mv "$VERSION_PATH" "$VERSION_BACKUP"
    VERSION_COPY=$VERSION_COPY_PATH
    cp -pPR "$VERSION_STAGE" "$VERSION_COPY"
    VERSION_INSTALLED=1
    mv "$VERSION_COPY" "$VERSION_PATH"
    VERSION_COPY=
else
    if path_exists "$VERSION_PATH"; then
        VERSION_BACKED_UP=1
        mv "$VERSION_PATH" "$VERSION_BACKUP"
    fi
    VERSION_INSTALLED=1
    mv "$VERSION_STAGE" "$VERSION_PATH"
    VERSION_STAGE=
fi

holds_install_lock || fail "another atomic installer took over $INSTALL_ROOT; rerun the installer"
switch_current "versions/$RELEASE_TAG_ENCODED"

# The launcher always points through `current`, so a switch never needs to replace it.
BIN_TARGET=$CURRENT_PATH/atomic
bin_target_now=
if [ -L "$BIN_PATH" ]; then
    bin_target_now=$(link_target "$BIN_PATH") || bin_target_now=
fi
if [ "$bin_target_now" != "$BIN_TARGET" ]; then
    ln -s "$BIN_TARGET" "$BIN_NEXT"
    if path_exists "$BIN_PATH"; then
        BIN_BACKED_UP=1
        mv "$BIN_PATH" "$BIN_BACKUP"
    fi
    BIN_INSTALLED=1
    mv "$BIN_NEXT" "$BIN_PATH"
fi
BIN_NEXT=

if ! "$BIN_PATH" --version >/dev/null; then
    fail "installed atomic --version check failed"
fi

INSTALL_COMMITTED=1
CURRENT_SWITCHED=0
if [ -n "$VERSION_STAGE" ]; then
    rm -rf "$VERSION_STAGE" || :
    VERSION_STAGE=
fi
if [ "$BIN_BACKED_UP" -eq 1 ]; then
    rm -rf "$BIN_BACKUP" || :
    BIN_BACKED_UP=0
fi
if [ "$CURRENT_BACKED_UP" -eq 1 ]; then
    rm -rf "$CURRENT_BACKUP" || :
    CURRENT_BACKED_UP=0
fi
if [ "$VERSION_BACKED_UP" -eq 1 ]; then
    rm -rf "$VERSION_BACKUP" || :
    VERSION_BACKED_UP=0
fi
# What `current` pointed at when an earlier installer was killed is no longer in use.
sweep_install_leftovers

# Replace an Intercom broker the previous version left running, when that is safe (#4538).
# A release without the command skips it; the install is already committed, so a failure only warns.
if release_has_intercom_command "$RELEASE_TAG" 2>/dev/null && installed_has_intercom_upgrade; then
    if ! "$BIN_PATH" intercom upgrade </dev/null; then
        printf 'warning: installed atomic, but "atomic intercom upgrade" failed; run it manually if new sessions do not start.\n' >&2
    fi
fi

print_install_summary
