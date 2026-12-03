---
name: restart-agent
description: Restart or reinstall an agent whose code is in your working folder after you changed it, wait for the result and read why it failed if it did.
---

# Restart agent

Use this skill when you changed the code of an agent that runs in this workspace and that agent's code lives in your working folder, and you want the running agent to use your change. You can only restart agents whose code is in your working folder. The server decides which agents those are; you cannot widen the list. It does not work for RoboTeam, RoboWork or any agent outside your folder, and it is refused on production.

Choose the operation like this. Use `reinstall` when `package.json` or a lock file (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`) changed, because only a reinstall rebuilds the dependencies. Use `restart` for every other change. Both read `manifest.json` again.

Run the script from this skill's directory with one JSON argument:

```sh
node scripts/run.mjs --input '{"op":"list"}'
node scripts/run.mjs --input '{"op":"restart","agent":"repo/agent"}'
node scripts/run.mjs --input '{"op":"reinstall","agent":"repo/agent","alias":"","waitSeconds":90}'
node scripts/run.mjs --input '{"op":"status","operation":"<operation id>"}'
```

`list` shows the agents you may restart or reinstall and why one is not available. `agent` is `repository/agent`. `alias` is optional and only needed when the agent runs under an alias. `waitSeconds` is 0 to 600 and defaults to 90. Use proper shell quoting.

The script prints one JSON line as soon as the operation exists, for example `{"ok":true,"state":"started","operation":"<id>"}`, then waits and prints one last JSON line. The last line is one of these. `{"ok":true,"action":...,"state":"succeeded"}` means the agent is running again. `{"ok":false,"error":...,"message":...,"cause":...,"nextStep":...}` means the restart failed or was refused. `{"ok":false,"error":"still_running","operation":...}` means the agent did not finish within the wait; run `status` with that operation id. The exit code is 0 on success, 1 on failure or refusal, 2 for bad input and 3 while still running.

Wait for the result before you edit that agent's files again, because a change made while the restart is starting can make it fail with `agent_source_changed`. When it fails, read `error`, `message` and `cause`, fix the code and run `restart` again. Follow `nextStep`. If it says a person must act or that the restart is not allowed, stop and tell the user. Do not look for another way around a refusal. The agent stays down after a failed restart until a restart succeeds. A refusal such as `agent_source_changed`, `host_hook_refused` or `runtime_privilege_refused` can also arrive after the agent's route was withdrawn, so the agent may be down even though nothing was restarted. For `agent_source_changed`, stop editing, then retry once. If it fails again, or for the other two, tell the user that a person can restart the agent from the Marketplace. The first version does not return the agent's own log output.

When the work is done, commit and push it. Restarting onto uncommitted code is allowed so that you can test, but unpublished work stops the next QA deploy until it is pushed or discarded.
