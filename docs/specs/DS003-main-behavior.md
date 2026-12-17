---
title: DS003-main-behavior
summary: Defines the essential user outcomes and hidden safeguards that make Explorer the integrated AchillesIDE workspace.
---

# DS003 Main Behavior

## Introduction

AchillesIDE enables a workspace user to work with files and agent-owned resources through one authenticated [Explorer](wiki.html#definition-explorer) application.

## Core Content

### Main Behavior Components

| Name | Explanation |
| --- | --- |
| Workspace navigation and editing | Users browse workspace or virtual resources, select a compatible preview, and edit only through the owning storage contract. |
| Agent-owned workflows | Users reach domain workflows through runtime plugins while the owning agent preserves authorization and state. |
| Persistent terminal management | Administrators open a shell in a folder on a chosen target with a chosen robot's home folder as HOME, keep it running when they close an embedded view in Explorer or a browser tab, reattach to it, watch other owners' shells and confirm Kill while Ploinky enforces ownership, lifetime and truthful stop outcomes. |
| Protected runtime access | [Ploinky](wiki.html#definition-ploinky) and [Explorer](wiki.html#definition-explorer) preserve router-authenticated access and workspace confinement for every essential path. |

### Workspace navigation and editing

The affected user is a workspace operator who needs to inspect and change files without leaving the [Explorer](wiki.html#definition-explorer) shell. A directory selection or URL route triggers `file-exp`, which resolves the selected filesystem or virtual [DPU](wiki.html#definition-dpu) path, lists it, and selects a preview or editor appropriate to the resource. The observable result is a coherent file, document, media, or Confidential workflow. [Explorer](wiki.html#definition-explorer) must preserve the distinction between normal workspace paths and agent-backed virtual resources; it must not write a virtual resource through the ordinary filesystem tools. As a hidden safeguard, a history navigation (hash change, Back, Forward) that arrives while [Explorer](wiki.html#definition-explorer) is still mounting the same page joins that mount instead of mounting a second copy, so the loading indicator never outlives the page change; a `file-exp` page that a newer navigation replaced during bootstrap stays inert and leaves the newer location in the address bar. Bootstrap also re-reads the address when the page root is set, so a navigation made while [Explorer](wiki.html#definition-explorer) was still loading opens the page the user navigated to last instead of being lost. Such a navigation is adopted only if it names a configured component; a runtime-plugin page or an unknown hash keeps the startup route.

Ordinary workspace file management also allows users to download a file unchanged or save a folder as a ZIP without leaving the current shell state. [Workspace operations](specsLoader.html?spec=DS010-workspace-operations.md) defines the protected transfer and private-data exclusions. This extends workspace file handling, not the authority of agent-backed virtual resources.

The virtual `/.data` tree lets users inspect private workspace files through DPU. Administrators see the data tree except the master key, and other users see only `agents/explorer`. Preview and download are read-only and use the same server-side authorization as listing.

### Agent-owned workflows

The affected user is a workspace operator who needs Git, [DPU](wiki.html#definition-dpu), meeting, or other installed domain actions in the same application. Task, [SOPLang](wiki.html#definition-soplang) and multimedia document workflows belong to the optional `legacy-agents` repository, which no deployment installs by default; they are available only after an administrator installs that repository. [Runtime plugin](wiki.html#definition-runtime-plugin) discovery reads the `IDE-plugins/*/config.json` bundles of every installed agent repository, whether or not its agent is enabled, and the [Explorer](wiki.html#definition-explorer) `applicationPlugins` policy controls which application plugins can mount. The observable result is a contextual control or settings surface that calls the owning agent. For research data, this includes verified file consumption and confirmed federated jobs whose raw participant data remains local. [Explorer](wiki.html#definition-explorer) must preserve the boundary that domain authorization, state, and mutation remain with the owning agent; [DPU](wiki.html#definition-dpu) remains responsible for every file-read [ACL](wiki.html#definition-acl) check, backend capability decision, confirmation, job transition, protected result, and provenance event.

With Data Sharing installed, workspace administrators configure Hugging Face, Zenodo and public DCAT catalogs. Members use **Tools → Data Sharing** to discover dataset references and see the shared workspace catalog. Data Sharing checks the Ploinky-signed identity and uses DPU Secrets for provider credentials. Data Sharing owns catalog metadata and transfers workspace files over authenticated HTTP routes.

### Interactive coding sessions

Administrators can use a coding session through the shared WebChat conversation interface or its native terminal. Both views control the same process and native context. Copilot retains its independent ALA conversation transport. DS010 defines the handoff, command support and history limits.

An administrator launches a coding agent from a folder's Open Coding Sessions Here menu. Both popup tabs initially list the folder's sessions, with robot and coding-agent labels. + New starts robot and coding-agent selection; supervised pairs select supervisor and worker separately. Both pair processes start, and only the Supervisor tab opens automatically. Worker remains available through the private control channel and can be opened separately from the pair list. The chooser and CLI share pair history and resume semantics and allow multiple running pairs in one folder without stopping existing pairs. Running roles expose an individual Kill action. New tabs use the same persistent WebTTY terminals as Live Sessions, preserving the selected cwd, ownership checks and single-use attachment handoff.

Administrators control background coding-session lifetime through a shared Explorer and CLI timer. By default, every thirty minutes without a new assignment the service programmatically interrupts the coding agent or paired worker and asks whether it has finished the current task. NO rearms the timer and sends a separate Continue working on the current task prompt; YES, a failed check or ten minutes without a valid response closes the session processes and descendants. Disabling the timer leaves the coding processes running across viewer detach until they exit, are killed or lose their runtime authorization. DS010 defines configuration and reset semantics.

### Persistent terminal management

An administrator starts a shell through Open Terminal Here by choosing a robot and a target. For RoboWork robots, Running agents is the default Environment and lists eligible running agents. The shell starts in the selected folder with the robot's original home as HOME. Ordinary processes in the selected agent can access that home, and files or open descriptors may remain accessible after the terminal ends. The chooser discloses this and the effects of using the robot's configuration and storing files in its home. RoboWork's default isolated shell and selected-image environments remain available. Terminals launch with Keep running. Closing, reloading or leaving a terminal tab or the Explorer tab, closing a watcher's view, or ending a login only detaches viewers, without an extra warning, so the owner can sign in again and reattach from another tab or device. Closing an embedded view of a running shell from Explorer (Detach view, switching session, or closing or replacing the Live Sessions panel) asks nothing and ends only that view, with a keep signal, so the shell keeps running; Kill is the only way Explorer stops a shell. The terminal tab has no policy control. [Live Sessions](wiki.html#definition-live-sessions) in the toolbar lists shells, embeds a view, opens an isolated tab with Open in new tab and confirms Kill. It never creates a shell. It shows a toolbar count of Stop-it shells that are still running, and reports a stop as confirmed, in progress or not confirmed. Other administrators can watch and Kill; only the owner can type, resize or change the policy. [Ploinky](wiki.html#definition-ploinky) enforces these permissions, a 24-hour idle timeout and a seven-day absolute lifetime. A decided owner demotion ends their shells at their next authenticated browser request, and Router restart ends all shells. Fresh single-use attach tokens remain in component-built URL fragments, never query strings, browser storage or resumable modal descriptors; only the session id and the view id are stored, never tokens, so a reload can re-attach. The observable result is a workspace shell that starts in the right folder with the right home, that the owner can revisit without keeping a browser view open until it is killed or exits, within [Ploinky](wiki.html#definition-ploinky)'s process lifetime.

### Protected runtime access

The affected user is any authenticated workspace participant. Starting [Explorer](wiki.html#definition-explorer) through [Ploinky](wiki.html#definition-ploinky) creates the router-mediated application path; [Explorer](wiki.html#definition-explorer) obtains allowed roots from its server-side configuration and guards browser restoration against an unauthenticated session. The observable result is that normal workspace functionality remains available only through the configured runtime boundary. Administrators can enable and disable optional capabilities through Marketplace on the local control origin or a configured public application origin. [Ploinky](wiki.html#definition-ploinky) validates the selected application's administrator session and exact-origin mutation proof before changing agent state. The hidden safeguard is server-side path and invocation validation, which prevents a browser selection or client payload from expanding filesystem or identity authority.

The product succeeds when users can complete workspace work through [Explorer](wiki.html#definition-explorer) while each domain agent remains the authority for its own protected operations.
