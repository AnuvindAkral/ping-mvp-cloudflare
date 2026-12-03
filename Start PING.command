#!/bin/zsh
cd -- "${0:A:h}" || exit 1
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  print "Install Node.js 22.18 or newer, then open this launcher again."
  read "?Press Return to close."
  exit 1
fi
if [[ ! -d node_modules ]]; then
  npm ci || exit 1
fi
npm start
read "?PING stopped. Press Return to close."
