#!/bin/sh
exec node "$(cd "$(dirname "$0")" && pwd)/security_probe_tool.mjs"
