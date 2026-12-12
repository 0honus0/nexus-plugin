export LC_ALL=C.UTF-8; unset ZIPOPT UNZIP UNZIPOPT ZIP; umask 077; unset CDPATH
command -v dd >/dev/null && command -v stty >/dev/null || exit 127
bad() { printf '%s:invalid\n' "$marker"; exit 82; }
take() { dd bs=1 count="$1" 2>/dev/null; }
ask() {
    prompt=$(take "${#1}")
    case "$prompt" in
      "$1") ;;
      "(line too long"*) bad ;;
      *) exit 1 ;;
    esac
    while modes=$(stty -a </dev/tty); do
        case " $modes " in
          *" -echo "*|*" -echo;"*)
            printf '%s:ready\n' "$marker" || exit 1
            IFS= read -r rest || exit 1
            return ;;
        esac
    done
    exit 1
}
run() {
    stty echo </dev/tty || exit 127
    {
        "$@" 2>&1 >/dev/null
        printf '\n%s\n' "$?"
    } | (
        if [ "$1" = zip ]; then
            ask 'Enter password: '
            ask 'Verify password: '
        else
            ask '[snapshot.zip] '
        fi
        # Retry, oversized input and a second member with a different
        # password all require another answer. Never try another password.
        case "$(take 1)" in
            p|'('| '[') bad ;;
            '') ;;
            *) exit 1 ;;
        esac
        IFS= read -r status || exit 1
        case "$status" in 0|2|82) exit "$status";; *) exit 1;; esac
    )
}
