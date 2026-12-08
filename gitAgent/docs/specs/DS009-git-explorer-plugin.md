---
title: DS009-git-explorer-plugin
summary: Users inspect changes, stage files, commit, synchronize, and resolve conflicts from the workspace shell.
---

# DS009-git-explorer-plugin

## Introduction

This specification defines the Git plugin surfaces, repository workflows, and ownership boundary between Explorer and the Git agent.

## Core Content



### Summary

Git integrates with Explorer through three application plugin surfaces:

- `git-tool-button`, mounted in `file-exp:toolbar`
- `git-menu-contributions`, contributing the `Add new repository` and `.gitignore` items to host-owned Explorer menus
- `git-clone-repository`, contributing the `Clone repository` item to the host-owned Explorer `New` menu

### Plugin Registration

According to [git-tool-button config](../IDE-plugins/git-tool-button/config.json):

- `pluginCategory`: `application`
- `id`: `git`
- `location`: `file-exp:toolbar`
- `component`: `git-tool-button`

According to [git-menu-contributions config](../IDE-plugins/git-menu-contributions/config.json):

- `pluginCategory`: `application`
- `contributionType`: `menu`
- `id`: `git`
- `location`: `file-exp:context-menu:file`, `file-exp:context-menu:directory`, `file-exp:new-menu`
- `menuModule`: `menu-contributions.js`

According to [git-clone-repository config](../IDE-plugins/git-clone-repository/config.json):

- `pluginCategory`: `application`
- `contributionType`: `menu`
- `id`: `git-clone`
- `location`: `file-exp:new-menu`
- `menuModule`: `menu-contributions.js`

### Dependency Graph

The public plugin mounts and coordinates dependent components such as:

- `git-panel`
- `git-repo-tree`
- `git-commit-actions`
- `git-commit-body`
- `git-credentials-prompt`
- `git-robot-credentials`
- `git-diff-viewer`
- `git-conflict-helper`

### Ownership Rules

Explorer owns:

- the toolbar slot
- the shared expanded modal, including fullscreen, resize, and close controls
- the rendered context menu and `New` menu surfaces
- the current host context
- generic page refresh events

The Git plugin owns:

- repository selection
- stage/unstage state
- commit, pull, push, and sync flows
- Git authentication prompts
- conflict resolution user interface (UI)
- menu action semantics such as `Add new repository` and `Clone repository` in the host-owned Explorer `New` menu
- menu action semantics such as `Add to .gitignore` and `Remove from .gitignore`
- direct ignore actions in `git-panel`, without a separate pattern-editing prompt
- AI commit-message generation with a panel-local busy overlay that keeps the Git content visible, prevents duplicate generation requests, and clears after either success or failure
- compact workspace repository discovery followed by per-repository status loading for dirty repositories whose change trees are expanded

The Git panel may expand dirty repositories automatically. A repository whose quick overview status is unavailable is also expanded and verified through the detailed status path instead of being presented as clean. Expansion through either the disclosure control or repository name triggers a dedicated `git_status` request when the repository detail is not cached. At most four repository status requests run concurrently, repeated expansion reuses the cached result, Refresh invalidates that cache, and a repository-local loading or error state remains visible while its detail is unavailable.

For ignore actions in Explorer context menus, the owning Git behavior is:

- `Add to .gitignore` appends the selected file or directory pattern to the repository `.gitignore`
- if the target is already tracked, `Add to .gitignore` removes it from the Git index, including cases where the index contains staged content that diverges from both `HEAD` and the worktree
- `Remove from .gitignore` removes the matching ignore rule and restores tracking when possible
- the file remains on disk in both cases

For the host-owned Explorer `New` menu, the owning Git behavior is:

- `Add new repository` uses the current Explorer directory as the parent path and opens a repository creation modal
- the Explorer global loader is shown from the menu action until the repository modal is rendered, and again after the modal closes until the repository operation and directory refresh complete and the new directory is visible in the Explorer tree
- the add modal lists the available GitHub organizations and, on selection, fills an editable remote URL with the selected organization URL
- outside a Git worktree, the add flow resolves from the remote: a GitHub repository URL, or a selected owner combined with the repository name, creates the remote through `git_create_github_repository`; any other remote URL initializes a local repository through `git_init_repository`
- `Clone repository` uses the current Explorer directory as the parent path and clones a selected GitHub repository, or a manual remote URL, into a new child directory
- inside a Git worktree, both the add and clone entries open an explicit `Add Git submodule` mode for an existing GitHub repository or a manual remote URL
- submodule mode accepts an editable local directory name, runs against the nearest enclosing repository, and refreshes Explorer after success
- creating or cloning an independent nested repository is forbidden; callers must use `git_submodule_add`
- submodule addition follows standard Git staging behavior: `.gitmodules` and the gitlink are staged, but no commit or push is automatic
- GitHub repository creation is unavailable in submodule mode because a new empty repository has no checkoutable commit
- GitHub repository remotes are stored in canonical clone form, such as `https://github.com/owner/name.git`
- manual initialization and clone flows reject a canonical remote that is already configured by another repository in the workspace, report the existing path, and create no target directory; equivalent GitHub HTTPS and SSH URLs count as the same remote
- if a later push needs to create a missing GitHub remote repository, Git authentication must be requested before the GitHub create call is attempted
- GitHub remote creation must target the owner encoded in the remote URL: use the authenticated user's repository endpoint only when that owner matches the authenticated login, otherwise use the organization repository endpoint for that owner

### Behavioral Specification

After an ambiguous GitHub create response, the agent may connect the exact requested branchless repository after the bounded read-only checks in DS004. The menu reports `Connected GitHub repository` for `reconciled: true` and `Created GitHub repository` for normal creation. Either success refreshes the directory once and releases the loader after refresh. An unresolved outcome displays verification-before-retry guidance and releases the loader without a success refresh.

1. Explorer mounts toolbar plugins and resolves menu contributions for host-owned menu surfaces.
2. Git UI components or Git menu modules read the current Explorer context.
3. The Git integration calls [`gitAgent`](wiki.html#definition-gitagent) over [Model Context Protocol](wiki.html#definition-mcp) ([MCP](wiki.html#definition-mcp)) for repository operations.
4. Credentials UI may capture a manual token or start GitHub device flow, but the token itself is persisted on the displayed robot through RoboTeam and RoboWork.
5. Explorer refreshes its visible state after Git operations complete.

### Git robot settings

Authentication opens on the user’s selected Git robot, initially `default`. A select control browses the shared robot catalog. Browsing changes only the configuration being inspected; “Use as my git robot” persists the personal selection. The active robot is visibly identified. The default robot carries a Workspace default marker and the text “Ploinky uses this robot for workspace Git operations.”

The displayed robot exposes editable commit name/email, GitHub connection status, personal-token status and a radio group for the authentication method. Save identity, Disconnect GitHub, and Save token act on that robot. Changing to an already configured method saves immediately. GitHub and token may coexist. A connected robot shows Disconnect GitHub. Credentials belong to the robot and changes affect everyone using it. All signed-in users can configure any robot. Missing RoboTeam or credential storage produces a visible error.

GitHub authorization starts automatically when GitHub is selected for a disconnected robot without a current code. Polling is bound to the inspected robot. Returning focus to the page checks a pending login immediately, without overlapping polls. Changing robots or closing the page cancels local polling and ignores stale responses; already submitted server work remains bound to its original robot. Token input is cleared after submission and is never populated with a stored token. Polling updates untouched name/email fields with the identity saved during GitHub login and preserves identity edits in progress. Manual edits remain drafts until Save identity. Save identity is disabled until a valid name/email differs from the saved identity. Save token is disabled until a nonblank token is entered. Both actions are disabled while saving.

Preferences retains its own Save and Cancel controls. Saving preferences never saves an identity or token draft. Authentication supplies its own per-action controls. The Commit tab returns to repository work. Opening a robot without credentials never imports another robot’s or a retired user’s credentials. The selected robot supplies server-side commit author and remote authentication even if browser state is stale.

### Commit Selection And Completion

Commit and Commit & Push must capture the selected files, folder prefixes and exclusions when the user starts the action. After remote preparation, they must await a complete `git_status` response for each selected repository before staging any files. A compact overview, cached display rows or a background status request must not decide the operation's input. A missing, incomplete or failed status response stops the commit and preserves the selection and draft. Full status, including files beyond the display row limit, is intersected with the captured selection; ignored-only paths are excluded. Sync uses this same selection rule.

The operation must stage the resolved selection, await the staged status, create the commit and then push when requested. Presenter closure before a pending preparation response returns must prevent new stage, commit or push operations. Already submitted Git operations remain server-owned. This ordering uses completion of the actual requests, without an added timeout, polling or artificial delay. The existing Git command deadlines remain unchanged.

For manual Commit and Commit & Push, no selected changes means no commit and no push; the panel must state this outcome and retain the selection and commit draft. Failures and aborted operations must not clear that input. A successful batch clears only the repositories that actually committed; skipped repositories retain their selection and the draft. The completion summary reports only completed Git operations. A fetch-only remote check, an up-to-date branch, a missing upstream or an unborn branch must not increment the pull count. Completing an existing merge is reported separately from executing a pull.

### Interaction Model

The plugin follows the Explorer presenter model and uses WebSkel as the UI framework.

Conflict color has priority in the Git changes tree: a row marked `is-conflicted` remains red (`#DB5C5C`) even when it also carries modified, new, untracked, ignored or deleted classes. Other status-color rules must exclude conflicted rows.

Repository Visibility is a settings draft confined to the credentials dialog. Toggling Show agent repositories changes the checkbox and dialog's repository choices without changing the Git changes list, persisting the preference or notifying other panels. The Git changes list, including background refreshes, uses the saved visibility until Save persists the preference and applies it to the panel. Cancel restores the saved checkbox and leaves the Git changes list unchanged, including when the saved preference is enabled. An unsuccessful Save leaves the saved preference and Git changes list unchanged.

- Click actions are declared with `data-local-action` and dispatched through presenter methods.
- Form-oriented events that WebSkel does not dispatch natively, such as `input`, `change`, and selected `keydown` flows, are handled through delegated listeners attached once at component root level.
- The plugin must not bind listeners repeatedly to individual controls during rerender cycles.
- Pointer-drag and scroll synchronization behaviors may still use direct DOM listeners because they model low-level browser interaction rather than presenter actions.

### Related Specs

- [DS000-vision](specsLoader.html?spec=DS000-vision.md)

[gitAgent](wiki.html#definition-gitagent) must preserve the responsibilities, boundaries, and observable results stated in this specification.

### Separate browser tab

Git’s launcher calls `assistOS.UI.openPluginPanel` with `gitAgent/git`, the optional selected repository path and the internal conflict-helper flag. Explorer resolves the descriptor and owns the shell, title, identity and loading. Git does not construct another modal descriptor; status reads, autocommit and conflict operations remain Git responsibilities. Open in new tab creates a separate Git panel through Explorer’s active-registry `panel` link. The explicit `panelPath` navigation value selects a repository within the current workspace; Git validates the boundary and initializes both `repoPath` and `selectedRepoPath`, so the normal first refresh retains that repository. It does not copy selected files, commit drafts, credentials, conflict actions or generic props into a URL. The original panel stays open. The link re-resolves the enabled plugin and its authorization on every page refresh.

The robot selector displays robot names without badges. The selection action appears only for a robot other than the user’s active Git robot. The token section exposes Save token without a removal action. Both authentication methods remain selectable before configuration. Selecting an unconfigured method starts GitHub authorization or displays the personal access token field. The saved active method changes only after configuration. Changing to another configured authentication method saves immediately without a separate button. A failed save restores the saved selection and displays the error.

Authentication initially shows a loading indicator while robot status is fetched. The robot selector, identity and authentication fields appear together only after a successful response. Failed loads show an error and a retry action instead of empty or stale credential fields.

Authentication places the robot selector and the action to make the selected robot active on the left. The horizontal Authentication method radio group appears above the chosen method's settings on the right, with the groups stacking when space is limited. An unconfigured robot defaults to GitHub; a configured robot shows its saved active method unless a GitHub authorization is already in progress. Completing GitHub authorization or saving a personal access token activates that method. Selecting a method before it is configured does not change the robot's saved authentication. The workspace default notice appears immediately below the robot selector when applicable.

Authentication uses three typography styles with one inherited font family: uppercase section headings at the section size and weight 700, labels and supporting text at the body size and weight 400, and field values, selectors, buttons and emphasized text at the same body size and weight 600. All body text uses the same line height. On screens up to 720px wide, body text and controls use 16px together, retaining the same three styles.

Authentication occupies the left column and Commit identity the right column on wide screens, with equal group heights. At widths of 1100px or less, Authentication appears above Commit identity.

The Active Git robot heading displays the active robot name beside it in bold accent blue. The overview explains that selecting a robot for configuration does not make it active and that commit identity sets attribution without granting remote access.

Selecting GitHub for a disconnected robot starts device authorization. The current code appears in the read-only Enter this code on GitHub field, with Not connected below it while authorization is pending. A current authorization is reused until it expires or the user requests a replacement via the Regenerate code icon beside the field label. The icon remains available during polling. A replacement request waits for the current poll and reuses the connection if that poll completes authorization. Disconnect GitHub keeps GitHub selected and requests a new code, including when a stored personal token becomes active. While GitHub remains selected, a replacement code is requested automatically when authorization ends without connecting. Failed code requests are retried while the GitHub settings remain open. Copy and Open link copies the device code and opens GitHub verification in a new tab in the same click. Copy failures leave manual copying available and do not prevent opening verification. Green checkmarks identify a connected GitHub account and a stored personal token, without implying a new live token validation.

The panel has exactly three navigation tabs in order: Commit, Authentication, Preferences. Commit is selected on opening, and no workspace-path header or settings icon is displayed. The tabs preserve the mounted commit view and its draft. Startup does not redirect to Authentication when credentials are missing or temporarily unavailable. Preferences provides Enable AutoSync, disabled by default when no preference exists; Save persists the draft and Cancel restores the saved value. Existing saved enabled choices are preserved.
