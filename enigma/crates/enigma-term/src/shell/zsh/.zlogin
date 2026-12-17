# Moss shell integration for zsh: your own .zlogin. After it, ZDOTDIR is yours again.
ZDOTDIR=$MOSS_USER_ZDOTDIR
[[ -r $ZDOTDIR/.zlogin ]] && builtin source $ZDOTDIR/.zlogin
unset MOSS_USER_ZDOTDIR __moss_dot
