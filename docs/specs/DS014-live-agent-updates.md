---
title: DS014-live-agent-updates
summary: Defines Marketplace update visibility, inline preview and apply, and the results reported by Ploinky.
---

## Introduction

Signed-in [Explorer](wiki.html#definition-explorer) users can apply eligible agent changes to the live workspace from Marketplace. The workspace operator enables the feature with `PLOINKY_AGENT_LIVE_UPDATES=enabled`.

## Core Content

### Discover and preview

Marketplace reads `/api/marketplace/agent-updates` using the authenticated browser session. The Router returns `enabled: true` and the canonical `repo`, `agent`, `drift` and `updatable` fields for each candidate. Explorer offers **Update** on rows marked `updatable` for administrators and other signed-in users alike. When the Router returns `409 agent_updates_disabled`, the update controls are absent.

If the listing returns `429`, Marketplace displays “Update status temporarily unavailable.”

**Update** posts `action: "update_agent"`, the canonical `repo` and `agent`, and `preview: true` to the same route. Explorer reuses the Marketplace session-bound CSRF proof for this request and for apply. It presents the changed files, restart scope and whether the whole workspace needs to restart in the agent row. File names and diagnostics render as text.

A plan with `kind: "refused"` shows **Update not possible**, followed by the Router's reason codes. The **Apply** action is absent for that plan. Other previews show each `changedPaths` entry as a status letter followed by its path. `changedPathsTruncated` adds “and more” to the list. `changedPathsUnavailable` shows “Changed files unavailable” in place of the list.

### Apply and report the result

**Apply** sends `preview: false` to the same route. The Router plans, re-verifies and applies the update under its workspace reservation. The signed-in user can apply directly with no administrator approval. An apply can restart the whole workspace when the Router determines that scope is required. The preview describes the plan at the time of its request.

When the Router accepts a whole-workspace apply with `202` and an operation ID, Marketplace reads that operation through the authenticated `GET /api/marketplace/agent-updates?operation=<id>` until the Router reports a terminal outcome. It honors `Retry-After` from the receipt and subsequent reads, with at least ten seconds between polls. A `429` leaves observation pending. The browser sends one apply POST and uses GET while waiting for the workspace to return.

| Router result | Marketplace feedback |
| --- | --- |
| Exit `0` | Update applied. If metadata remains `staged` or `unsynced`, show a warning that the code is live and repository metadata still needs synchronization. |
| Exit `1` with an outcome code | Update failed with the reported code. If the plan was refused, show its reason codes. |
| Exit `3` | Update rolled back. |
| Exit `4` | Recovery required. |
| Exit `5` | Code activated, but launch verification could not prove the update. |
| `409 operation_reserved` | Another update is in progress. |

Marketplace shows any recovery ID returned with the result, including a direct failure response.

RoboTeam can apply an update through the same route from a robot run using its own Router bearer. The Router checks the caller's `agentUpdateRequests` declaration. The runtime switch controls availability for both entry points.
