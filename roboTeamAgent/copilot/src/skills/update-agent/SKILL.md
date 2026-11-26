---
name: update-agent
description: Apply the current code for a workspace agent when the user asks you to update it live. Use the exact repository and agent names.
---

# Update Agent

Run `node scripts/run.mjs --input 'repo/agent'` using the script path in this skill folder. Replace `repo/agent` with the exact target. Invoke it only when the user requests live activation. The Router plans and applies the update in one call with the current run's capability. A change can restart the whole workspace.

Report the JSON result to the user. A JSON `exit` of 0 means success, 3 means rolled back, 4 means recovery required and 5 means activated with launch unproven. Include restart scope, metadata warnings, and any recovery ID when supplied. If `operation_reserved` is returned, another workspace operation is in progress. If the result is unavailable or the callback was already dispatched, report that the outcome is unknown and avoid retrying the update automatically.

If the JSON outcome is `running`, the Router accepted the update and will report the final result after the workspace restart. Report the operation ID and that the final outcome is pending.
