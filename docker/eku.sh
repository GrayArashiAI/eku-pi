#!/bin/sh
# The command for the owner's agent: docker compose exec -T app eku help
exec node /app/apps/server/dist/cli/eku.js "$@"
