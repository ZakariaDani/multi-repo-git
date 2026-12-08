<p align="center">
  <img src="media/icon.png" width="96" alt="Multi-Repo Git icon">
</p>

<h1 align="center">Multi-Repo Git</h1>

<p align="center">
  Checkout, update, merge and push across every git repository in your VS Code workspace.
</p>

If one feature touches several repositories, you end up repeating the same git commands in each of them.
This extension gives you one branches menu that acts on all of them, much like the branches popup of
JetBrains IDEs.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Getting started](#getting-started)
- [What each action does](#what-each-action-does)
- [Pull requests](#pull-requests)
- [Settings](#settings)
- [Safety](#safety)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Features

- **One status bar button** showing the current branch, with a menu for all repositories.
- **A side bar view** with a Repositories panel and a Branches panel.
- **Checkout** a branch in every repository that has it. The others stay where they are.
- **Update** all repositories, or a single branch without checking it out.
- **New branch** in the repositories you choose, cut from a base branch or from where you are.
- **Merge** with a preview that says which repositories will conflict, before anything changes.
- **Push** with a preview, and optionally open a pull request page for each repository.
- **Any git remote**: GitHub, GitLab, Bitbucket, Azure DevOps, Gitea, Forgejo or your own server.
- No dependencies, no telemetry, no account and no API token.

## Requirements

| | Version |
|---|---|
| VS Code | 1.90 or later |
| Git | 2.38 or later, available on your `PATH` or set in `git.path` |

The automated tests of the git operations run on Linux, macOS and Windows. The VS Code interface has only been
used on Windows so far.

## Installation

### From the Marketplace

Search for **Multi-Repo Git** in the Extensions view of VS Code, or open its
[Marketplace page](https://marketplace.visualstudio.com/items?itemName=ZakariaDani20.multi-repo-git).
From a terminal:

```bash
code --install-extension ZakariaDani20.multi-repo-git
```

### Download a release

1. Download the `.vsix` file from the [latest release](https://github.com/ZakariaDani/multi-repo-git/releases/latest).
2. In VS Code, run **Extensions: Install from VSIX...** and pick the file, or from a terminal:

   ```bash
   code --install-extension multi-repo-git-0.8.2.vsix
   ```

3. Run **Developer: Reload Window**.

### Build from source

Needs [Node.js](https://nodejs.org) 20 or later:

```bash
git clone https://github.com/ZakariaDani/multi-repo-git.git
cd multi-repo-git
npx --yes @vscode/vsce package
code --install-extension multi-repo-git-0.8.2.vsix
```

Then run **Developer: Reload Window** in VS Code.

To remove it: `code --uninstall-extension ZakariaDani20.multi-repo-git`.

## Getting started

1. Open the folder that contains your repositories. For example:

   ```
   my-project/          <- open this folder
   ├─ backend/
   │  ├─ users-service/    (git repository)
   │  └─ orders-service/   (git repository)
   └─ web-app/             (git repository)
   ```

   Repositories are found up to two folder levels below each workspace folder.
2. Click the button with the repository icon in the status bar, or the **Multi-Repo Git** icon in the activity bar.
3. Pick an action, a repository or a branch.

If the activity bar icon is hidden, right-click the activity bar and tick **Multi-Repo Git**.

### Status bar menu

| Section | Contents |
|---|---|
| All repositories | Update all, Fetch all, New branch, Push, Merge, Rescan |
| Repositories | Each repository with its branch, commits ahead and behind, and changed files |
| Local branches | Each branch and how many repositories have it |
| Remote branches | The same for `origin/…` branches |

Type to filter the list.

### Side bar

- **Repositories**: the buttons in the panel title act on all repositories. The buttons on a row update or push
  that one repository. Click a row for more actions.
- **Branches**: grouped into **Local** and **Remote**. The buttons on a row update, check out or merge the branch.

Every action is also in the command palette under **Multi-Repo Git**.

## What each action does

Results appear in the **Multi-Repo Git** output panel, one line per repository, marked
`OK`, `SKIPPED`, `CONFLICT` or `FAILED` with the reason.

### Checkout

Switches every repository that has the branch, creating a local tracking branch from the remote when needed.
If only a second remote has it (a fork, for example),
that one is used; if several do and the main one does not, the repository is skipped rather than guessed.
Repositories without it are left alone. Uncommitted changes come with you; if git would have to overwrite them,
it refuses and the repository is reported as failed.

Checking out `origin/x` switches to your local `x`. It does not update an existing local `x`.

### Update

| What you update | What happens |
|---|---|
| All repositories | Fetches, then fast-forwards the current branch of each |
| A local branch you are not on | Fetches, then fast-forwards it without touching your working files |
| An `origin/…` branch | Fetches that branch only; no local branch changes |

Update only ever fast-forwards. A branch that has diverged is skipped, so that you decide how to merge it.

### New branch

Asks for a name, a starting point and the repositories. Repositories with uncommitted changes are ticked for you.

- **From the base branch**: the latest remote copy of `multiRepoGit.baseBranch`, or of each repository's default
  branch when that setting is empty.
- **From the current branch** of each repository.

The new branch is set to track the remote branch of the **same name**, never the branch it was cut from.

### Merge

Pick the branch to merge into your current one. Before anything changes you see, for each repository, how many
commits would arrive and whether the merge **will conflict**, with the file names. Conflicting repositories are
not ticked.

If a merge stops on conflicts, resolve them in VS Code as usual, or use **Abort merge** in the menu.

### Push

Lists the repositories with something to push and where each branch will go. You tick the ones you want and
confirm.

- The current branch is always pushed to the remote branch of the same name.
- A push directly to the base or default branch is flagged and not ticked.
- The extension never force-pushes.

## Pull requests

In the push confirmation, choose **Push and create PR** and pick a target branch. After pushing, the extension
opens your host's "new pull request" page in the browser, one tab per repository. You review it and create it
there. Nothing is sent through an API.

| Host | Setup |
|---|---|
| github.com, gitlab.com, bitbucket.org, Azure DevOps, codeberg.org, gitea.com | None |
| GitHub Enterprise, self-hosted GitLab, Gitea, Forgejo, Bitbucket Data Center | Name the server type |
| Anything else | Give an address template |

```json
"multiRepoGit.pullRequestHosts": {
  "git.example.com": "gitlab",
  "code.example.com": "bitbucket-server",
  "other.example.com": "https://{host}/{path}/new-review?from={source}&into={target}"
}
```

Server types: `github`, `gitlab`, `gitea`, `bitbucket-server`, `bitbucket-cloud`, `azure`.

Template placeholders: `{host}`, `{path}` (the full repository path), `{owner}`, `{repo}`, `{source}`, `{target}`.

Hosts change their addresses from time to time, and not every format here has been checked against a live
server. Check the source and target branches on the page. A template also overrides the built-in address of a
public host, and a pull request with a fix is welcome.

## Settings

| Setting | Default | Description |
|---|---|---|
| `multiRepoGit.baseBranch` | empty | Branch that new branches are cut from. Empty means each repository's default branch. |
| `multiRepoGit.scanDepth` | `2` | Folder levels searched below each workspace folder. |
| `multiRepoGit.excludeFolders` | `node_modules`, `target`, `build`, `dist` | Folder names that are never searched. Setting this replaces the whole list. |
| `multiRepoGit.pullRequestHosts` | `{}` | Server type or address template per host, see [Pull requests](#pull-requests). |

Put them in the workspace's `.vscode/settings.json` to keep them per project:

```json
{
  "multiRepoGit.baseBranch": "develop",
  "multiRepoGit.excludeFolders": ["node_modules", "target", "build", "dist", "archive"]
}
```

## Safety

- Never force-pushes, stashes, resets or deletes branches.
- Push, merge and abort merge ask for confirmation. Checkout, update and fetch act at once; update only
  fast-forwards.
- Git is run directly, without a shell. Branch names that git could read as options are ignored.
- Disabled in untrusted workspaces, because it runs git in the folders you open.
- One operation runs at a time. A repository that fails does not stop the others, so check the results:
  an action can succeed in some repositories and not in others.

## Troubleshooting

### "SSH login failed"

The extension cannot show a passphrase prompt. A passphrase-protected key has to be loaded in an SSH agent.

On Windows, once, in an administrator PowerShell:

```powershell
Set-Service ssh-agent -StartupType Automatic
Start-Service ssh-agent
```

Then in a normal PowerShell, with the path of your key:

```powershell
ssh-add $env:USERPROFILE\.ssh\id_ed25519
git config --global core.sshCommand C:/Windows/System32/OpenSSH/ssh.exe
```

The last command makes git use the Windows SSH client, which is the one that talks to this agent.

On macOS and Linux, `ssh-add ~/.ssh/id_ed25519` is usually enough.

### "HTTPS login failed"

Set up a [credential helper](https://git-scm.com/doc/credential-helpers), or sign in once with `git fetch` in a
terminal.

### A repository is missing

Check `multiRepoGit.scanDepth` and `multiRepoGit.excludeFolders`, then use **Rescan repositories**.
Folders starting with a dot are not searched.

### Deleted branches still show under Remote

Fetching does not remove references to branches deleted on the server. Run `git fetch --prune` in the
repository, or set `git config --global fetch.prune true`.

## Development

Plain JavaScript with no build step and no dependencies.

| File | Contents |
|---|---|
| `extension.js` | Commands, menus and side bar |
| `lib/operations.js` | Git operations, free of any VS Code code |
| `lib/pull-requests.js` | Pull request addresses per host |
| `lib/repos.js` | Repository discovery |
| `lib/git.js` | Runs git |

```bash
npm test
```

The tests create throwaway repositories in the system temporary folder and need no network.

To try a change, open the folder in VS Code and press `F5`, choosing **VS Code Extension Development** if asked.

Issues and pull requests are welcome. Please add a test for any change in `lib/`.

## License

[MIT](LICENSE)
