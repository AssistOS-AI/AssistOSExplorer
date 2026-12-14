#!/bin/sh
exec node "$(cd "$(dirname "$0")" && pwd)/security_monitor_tool.mjs"
