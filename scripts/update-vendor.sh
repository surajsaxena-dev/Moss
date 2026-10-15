#!/bin/sh
# Make the tarballs of the Rumi packages in vendor/ again, from a Rumi checkout:
#   @rumi/app-sdk  -> vendor/rumi-app-sdk-<version>.tgz
#   @rumi/design   -> vendor/rumi-design-<version>.tgz
#
# The Rumi checkout comes from RUMI_DIR, or ../Rumi next to this project.
# The script writes only into vendor/ of Moss. Then it installs again with
# the packages of the local store (no network).
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
rumi=${RUMI_DIR:-"$here/../Rumi"}

if [ ! -f "$rumi/sdk/package.json" ] || [ ! -f "$rumi/design/package.json" ]; then
  echo "update-vendor: no Rumi checkout at $rumi (set RUMI_DIR)." >&2
  exit 1
fi

mkdir -p "$here/vendor"
for pkg in sdk design; do
  echo "update-vendor: pack $rumi/$pkg"
  (cd "$rumi/$pkg" && pnpm pack --pack-destination "$here/vendor")
done

cd "$here"
pnpm install --offline
echo "update-vendor: done. Run pnpm typecheck, pnpm test and pnpm build."
