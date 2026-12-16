# Moss shell integration for zsh: your own .zprofile.
__moss_dot=$ZDOTDIR
ZDOTDIR=$MOSS_USER_ZDOTDIR
[[ -r $ZDOTDIR/.zprofile ]] && builtin source $ZDOTDIR/.zprofile
MOSS_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$__moss_dot
