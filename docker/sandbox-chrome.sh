#!/bin/sh
# The Chrome that commands start through Playwright. One at a time in the whole sandbox, since each
# takes a few hundred MB; the lock ends with the browser, which keeps the descriptor.
DIR=/usr/local/lib/headless-shell
exec 9<"$DIR/headless-shell"
flock -w 25 9 || {
  echo 'Another chat is using the browser. Try again in a minute.' >&2
  exit 1
}
exec "$DIR/headless-shell" "$@"
