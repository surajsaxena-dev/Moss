# Moss shell integration for zsh: your own .zshrc, then the marks for Moss.
__moss_dot=$ZDOTDIR
ZDOTDIR=$MOSS_USER_ZDOTDIR
[[ -r $ZDOTDIR/.zshrc ]] && builtin source $ZDOTDIR/.zshrc
MOSS_USER_ZDOTDIR=$ZDOTDIR
# The system zshrc of macOS puts the history in $ZDOTDIR, which was this
# folder then. Your history stays in your own folder.
if [[ $HISTFILE == $__moss_dot/* ]]; then
  HISTFILE=$MOSS_USER_ZDOTDIR/.zsh_history
fi
ZDOTDIR=$__moss_dot
builtin source $__moss_dot/moss.zsh
if [[ ! -o login ]]; then
  ZDOTDIR=$MOSS_USER_ZDOTDIR
  unset MOSS_USER_ZDOTDIR __moss_dot
fi
