# Yubi and Kaji in your terminal. Optional: load this file at the end of your ~/.bashrc
# (the settings of the extension have a button that copies the line to do it).
#
#   yubi ..., kaji ...   talk to them: try `yubi help`
#   your own commands    they react when one fails, takes long, or makes a commit or a push
#
# Everything goes through the local D-Bus, and the text of your commands never leaves the shell: the rabbits only
# get the exit code, the duration or the kind (commit, push).
# YUBI_QUIET=1 turns the reactions off in one terminal; YUBI_LONG is how many seconds "takes long" means.

if [[ $- == *i* && -n $DBUS_SESSION_BUS_ADDRESS && -z $__yubi_on ]] && command -v dbus-send >/dev/null; then
  __yubi_on=1
  YUBI_LONG=${YUBI_LONG:-10}

  # __yubi_send COMMAND TEXT RABBIT: in the background, so that the prompt never waits
  __yubi_send() {
    ( dbus-send --session --type=signal /io/github/yberudev/Yubi io.github.yberudev.Yubi.Do \
        string:"$1" string:"$2" string:"${3:-yubi}" >/dev/null 2>&1 & )
  }

  # ---------- the yubi and kaji commands ----------
  yubi() { __yubi_talk yubi "$@"; }
  kaji() { __yubi_talk kaji "$@"; }

  __yubi_talk() {
    local who=$1 what=${2:-help}
    shift 2 || shift
    case $what in
      help | -h | --help) __yubi_help; return ;;
      hello | carrot | pet | jump | window | dance | sleep | look | hide | show | walk | run | wave | twirl | wash | scratch | \
        stretch | dig | flower | work | train | sit | down | fly | land | blast | clones | normal | kiss | hug | fight | nap | tag | duet)
        set -- "$what" ;;
      orb) set -- blast ;;
      power)
        [[ $1 =~ ^([1-7]|max|)$ ]] || { echo "Usage: $who power [1-7|max]" >&2; return 2; }
        set -- power "$1" ;;
      sound)
        [[ $1 =~ ^(on|off|)$ ]] || { echo "Usage: $who sound [on|off]" >&2; return 2; }
        set -- sound "$1" ;;
      say)
        [[ $# -gt 0 ]] || { echo "Usage: $who say \"text\"" >&2; return 2; }
        set -- say "$*" ;;
      *) echo "$who: I don't know \"$what\" (try: $who help)" >&2; return 2 ;;
    esac
    if [[ $(gsettings get org.cinnamon enabled-extensions 2>/dev/null) != *yubi-pet@yberudev* ]]; then
      echo 'Yubi and Kaji are off. You can turn them on in System Settings > Extensions.' >&2
      return 1
    fi
    __yubi_send "$1" "$2" "$who"
  }

  __yubi_help() {
    cat <<'END'
  (\(\     yubi ... talks to Yubi; kaji ... talks to Kaji
  ( -.-)
  o_(")(")  yubi hello | carrot | pet | jump | window
            yubi dance | sleep | look | hide | show
            yubi walk | run | wave | twirl | wash | scratch
            yubi stretch | dig | flower | work | train
            yubi sit | down     on top of a window
            yubi say "text"
            yubi power          one level up (1 to 7)
            yubi power 5|max    straight to that form
            yubi fly | land | blast
            yubi normal         back to the normal form
            kaji power [1-4|max] | orb | clones
  Together: yubi kiss | hug | fight | nap | tag | duet
            yubi sound [on|off] the sounds of the fights
END
  }

  # ---------- how your own commands went ----------
  # PS0 is expanded right before each command: it stores the time without starting any process
  __yubi_start=
  PS0='${PS1:$((__yubi_start=SECONDS+1,0)):0}'"$PS0"

  __yubi_prompt() {
    local status=$? start=$__yubi_start seconds line
    __yubi_start=
    [[ -z $start || -n $YUBI_QUIET ]] && return $status
    seconds=$((SECONDS + 1 - start))
    line=$(HISTTIMEFORMAT='' builtin history 1)     # "  123  git push"
    line=${line#"${line%%[![:space:]]*}"}; line=${line#*[[:space:]]}; line=${line#"${line%%[![:space:]]*}"}
    if [[ $line =~ ^(yubi|kaji)( |$) ]]; then
      :
    elif ((status >= 128)); then                    # Ctrl+C and the like are not errors
      :
    elif ((status != 0)); then
      # these return 1 just to say "not found" or "they differ"
      [[ $status == 1 && $line =~ ^(grep|rg|diff|test|\[|pgrep|which)( |$) ]] || __yubi_send error "$status"
    elif [[ $line =~ ^git\ push ]]; then
      __yubi_send push
    elif [[ $line =~ ^git\ commit ]]; then
      __yubi_send commit
    elif ((seconds >= YUBI_LONG)) &&
      ! [[ $line =~ ^(sudo\ )?(nano|vim?|nvim|emacs|less|man|top|htop|btop|ssh|tmux|bash|watch|python3?$) ]]; then
      if ((seconds >= 60)); then __yubi_send 'done' "$((seconds / 60)) min"; else __yubi_send 'done' "$seconds s"; fi
    fi
    return $status
  }

  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then
    PROMPT_COMMAND=(__yubi_prompt "${PROMPT_COMMAND[@]}")
  else
    PROMPT_COMMAND="__yubi_prompt${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
  fi
fi
