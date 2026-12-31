#!/bin/sh
# Start STEP. First run: copy .env.example to .env first.
[ -f .env ] || { echo "Create your settings file first:  cp .env.example .env"; exit 1; }
exec node server.js
