# The marks for Moss. They are invisible in the terminal.
#   OSC 133 A: a prompt starts.   OSC 133 C: a command starts.
#   OSC 133 D;<code>: the command stopped with this exit code.
#   OSC 633 E;<line>: the command line.   OSC 7: the folder.
[[ -n $__moss_marks ]] && return
typeset -g __moss_marks=1 __moss_running=

__moss_esc() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//;/\\x3b}
  s=${s//$'\n'/\\x0a}
  s=${s//$'\r'/\\x0d}
  s=${s//$'\e'/\\x1b}
  s=${s//$'\a'/\\x07}
  builtin print -rn -- $s
}

__moss_precmd() {
  local code=$?
  if [[ -n $__moss_running ]]; then
    builtin printf '\e]133;D;%s\a' $code
    __moss_running=
  fi
  local dir=${PWD//\%/%25}
  builtin printf '\e]7;file://%s%s\a' "${HOST}" "${dir// /%20}"
  builtin printf '\e]133;A\a'
}

__moss_preexec() {
  __moss_running=1
  builtin printf '\e]633;E;%s\a' "$(__moss_esc "$1")"
  builtin printf '\e]133;C\a'
}

autoload -Uz add-zsh-hook
add-zsh-hook precmd __moss_precmd
add-zsh-hook preexec __moss_preexec
