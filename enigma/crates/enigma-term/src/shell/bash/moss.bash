# Moss shell integration for bash.
# Moss starts bash with this file as its start file. It reads your files as a
# login shell does, then adds the marks for Moss. The marks are invisible.
#   OSC 133 A: a prompt starts.   OSC 133 C: a command starts.
#   OSC 133 D;<code>: the command stopped with this exit code.
#   OSC 633 E;<line>: the command line.   OSC 7: the folder.
if [ -r /etc/profile ]; then . /etc/profile; fi
if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"
fi

if [ -z "$__moss_marks" ]; then
  __moss_marks=1
  __moss_ready=
  __moss_running=

  __moss_esc() {
    local s=$1
    s=${s//\\/\\\\}
    s=${s//;/\\x3b}
    s=${s//$'\n'/\\x0a}
    s=${s//$'\r'/\\x0d}
    s=${s//$'\033'/\\x1b}
    s=${s//$'\007'/\\x07}
    builtin printf '%s' "$s"
  }

  __moss_status() {
    local code=$?
    if [ -n "$__moss_running" ]; then
      builtin printf '\033]133;D;%s\007' "$code"
      __moss_running=
    fi
    return $code
  }

  __moss_prompt() {
    local dir=${PWD//\%/%25}
    builtin printf '\033]7;file://%s%s\007' "$HOSTNAME" "${dir// /%20}"
    builtin printf '\033]133;A\007'
    __moss_ready=1
  }

  __moss_debug() {
    [ -n "$COMP_LINE" ] && return
    [ -z "$__moss_ready" ] && return
    __moss_ready=
    __moss_running=1
    builtin printf '\033]633;E;%s\007' "$(__moss_esc "$BASH_COMMAND")"
    builtin printf '\033]133;C\007'
  }

  trap '__moss_debug' DEBUG
  PROMPT_COMMAND="__moss_status${PROMPT_COMMAND:+; $PROMPT_COMMAND}; __moss_prompt"
fi
