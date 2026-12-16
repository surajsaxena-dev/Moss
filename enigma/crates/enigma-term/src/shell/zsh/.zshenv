# Moss shell integration for zsh.
# Moss starts zsh with ZDOTDIR set to this folder. Each file here reads your
# own file first, from your own ZDOTDIR (or your home folder).
__moss_dot=$ZDOTDIR
ZDOTDIR=${MOSS_USER_ZDOTDIR:-$HOME}
[[ -r $ZDOTDIR/.zshenv ]] && builtin source $ZDOTDIR/.zshenv
MOSS_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$__moss_dot
