// SECMON_TEST_MARKER_5b1c0e7a9d2f4f3a8c612e4b7a9d0c13
// A static script on the read-only code mount of the strict test agent. It carries the fixed test marker and does nothing else:
// the agent's start program runs it on order ("script" case, path /code/tools/marker.js, optionally after delaySeconds).
setInterval(() => {}, 1e6);
