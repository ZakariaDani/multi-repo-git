const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { createGit } = require('./lib/git');
const {
  createOperations, mapLimited, plural, DEFAULT_BRANCH,
} = require('./lib/operations');
const { discoverRepos, gitDirectory, readHeadBranch } = require('./lib/repos');
const { createListView, createEntry, createGroup } = require('./lib/views');

const WATCHED_GIT_FILES = new Set(['HEAD', 'index', 'FETCH_HEAD', 'MERGE_HEAD', 'ORIG_HEAD']);

const STATUS_ICONS = {
  done: 'OK      ', skipped: 'SKIPPED ', conflict: 'CONFLICT', failed: 'FAILED  ',
};

let output;
let statusBar;
let operations;
let repos = [];
let views = [];
let watchers = [];
let busy = false;
let refreshTimer;
let viewTimer;

const settings = () => vscode.workspace.getConfiguration('multiRepoGit');

const separator = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });

function activeRepo() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return undefined;
  }
  const file = editor.document.uri.fsPath.toLowerCase();
  return repos
    .filter((repo) => file.startsWith(`${repo.path.toLowerCase()}${path.sep}`))
    .sort((first, second) => second.path.length - first.path.length)[0];
}

function refreshStatusBar() {
  if (repos.length === 0) {
    statusBar.hide();
    return;
  }
  const heads = repos.map((repo) => ({ repo, branch: readHeadBranch(repo.path) }));
  const distinct = [...new Set(heads.map((head) => head.branch))];
  const active = activeRepo();
  let label = distinct.length === 1 ? distinct[0] : `${distinct.length} branches`;
  if (active) {
    label = readHeadBranch(active.path);
  }
  statusBar.text = `$(repo) $(git-branch) ${label} $(chevron-down)`;
  statusBar.tooltip = heads.map((head) => `${head.repo.name}: ${head.branch}`).join('\n');
  statusBar.show();
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshStatusBar, 300);
}

// Separate from the status bar because filling the side bar runs git in every repository.
function scheduleViewRefresh() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => views.forEach((view) => view.refresh()), 500);
}

function loadRepos() {
  watchers.forEach((watcher) => watcher.close());
  watchers = [];
  const roots = (vscode.workspace.workspaceFolders || [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
  repos = discoverRepos(roots, settings().get('scanDepth'), settings().get('excludeFolders'));
  repos.forEach((repo) => {
    try {
      watchers.push(fs.watch(gitDirectory(repo.path), (event, file) => {
        if (WATCHED_GIT_FILES.has(file)) {
          scheduleRefresh();
          scheduleViewRefresh();
        }
      }));
    } catch (error) {
      output.appendLine(`Cannot watch ${repo.name}: ${error.message}`);
    }
  });
  refreshStatusBar();
  scheduleViewRefresh();
}

/** Runs one operation at a time and writes one result line per repository. */
async function report(title, items, task) {
  if (busy) {
    vscode.window.showWarningMessage('Another Multi-Repo Git operation is still running.');
    return [];
  }
  busy = true;
  try {
    const results = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title },
      (progress) => {
        let finished = 0;
        return mapLimited(items, async (item) => {
          const repo = item.repo || item;
          let result;
          try {
            result = await task(item);
          } catch (error) {
            result = { repo, status: 'failed', detail: error.message };
          }
          finished += 1;
          progress.report({ message: `${finished}/${items.length}`, increment: 100 / items.length });
          return result;
        });
      },
    );
    output.appendLine(`\n[${new Date().toLocaleTimeString()}] ${title}`);
    const width = Math.max(...results.map((result) => result.repo.name.length));
    results.forEach((result) => {
      output.appendLine(`  ${STATUS_ICONS[result.status]}  ${result.repo.name.padEnd(width)}  ${result.detail}`);
    });
    announce(title, results);
    return results;
  } finally {
    busy = false;
    refreshStatusBar();
    scheduleViewRefresh();
  }
}

function announce(title, results) {
  const count = (status) => results.filter((result) => result.status === status).length;
  const summary = ['done', 'skipped', 'conflict', 'failed']
    .filter((status) => count(status) > 0)
    .map((status) => `${count(status)} ${status}`)
    .join(', ');
  let show = vscode.window.showInformationMessage;
  if (count('conflict') + count('failed') > 0) {
    show = vscode.window.showWarningMessage;
    output.show(true);
  }
  show(`${title}: ${summary}`, 'Show details').then((choice) => {
    if (choice) {
      output.show(true);
    }
  });
}

const collectStates = (targets) => mapLimited(targets, operations.state);

async function pickRepos(title, items) {
  const picked = await vscode.window.showQuickPick(items, {
    title, canPickMany: true, ignoreFocusOut: true, matchOnDescription: true,
  });
  return picked && picked.length > 0 ? picked : undefined;
}

async function confirm(message, lines, action) {
  const choice = await vscode.window.showWarningMessage(
    message,
    { modal: true, detail: lines.join('\n') },
    action,
  );
  return choice === action;
}

function noteBlocked(title, plans) {
  const blocked = plans.filter((plan) => plan.blocked);
  if (blocked.length === 0) {
    return;
  }
  output.appendLine(`\n[${new Date().toLocaleTimeString()}] ${title}: left out`);
  blocked.forEach((plan) => output.appendLine(`  ${plan.repo.name}: ${plan.blocked}`));
}

const updateAll = (targets = repos) => report('Update', targets, operations.update);

const updateBranch = (branch, targets, remote) => report(
  `Update ${branch}`,
  targets,
  (repo) => (remote ? operations.fetchBranch(repo, branch) : operations.updateBranch(repo, branch)),
);

const withoutRemote = (name) => name.slice(name.indexOf('/') + 1);

async function pickRepoBranch(repo, title, excluded) {
  const known = await operations.branches(repo);
  return vscode.window.showQuickPick([
    separator('Local'),
    ...known.local.filter((name) => name !== excluded).map((name) => ({ label: name, remote: false })),
    separator('Remote'),
    ...known.remote.map((name) => ({ label: name, remote: true })),
  ], { title });
}

const fetchAll = (targets = repos) => report('Fetch', targets, operations.fetch);

const checkoutBranch = (branch, targets = repos) => report(
  `Checkout ${branch}`,
  targets,
  (repo) => operations.checkout(repo, branch),
);

async function newBranch(targets = repos) {
  if (targets.length === 0) {
    return;
  }
  const name = await vscode.window.showInputBox({
    title: 'New branch',
    prompt: 'Branch name, for example the ticket number',
    ignoreFocusOut: true,
    validateInput: async (value) => {
      if (!value || await operations.isValidBranchName(targets[0], value)) {
        return undefined;
      }
      return 'Not a valid branch name';
    },
  });
  if (!name) {
    return;
  }
  const baseBranch = settings().get('baseBranch');
  const base = await vscode.window.showQuickPick([
    {
      label: baseBranch ? `From ${baseBranch}` : 'From the default branch',
      description: baseBranch ? 'latest from the remote' : 'of each repository, latest from the remote',
      base: baseBranch || DEFAULT_BRANCH,
    },
    { label: 'From the current branch', description: 'of each repository' },
  ], { title: `Cut ${name} from`, ignoreFocusOut: true });
  if (!base) {
    return;
  }
  let selected = targets;
  if (targets.length > 1) {
    const states = await collectStates(targets);
    const picked = await pickRepos(`Create ${name} in`, states.map((current) => ({
      label: current.repo.name,
      description: describe(current),
      picked: current.changes > 0,
      repo: current.repo,
    })));
    if (!picked) {
      return;
    }
    selected = picked.map((item) => item.repo);
  }
  await report(`New branch ${name}`, selected, (repo) => operations.createBranch(repo, name, base.base));
}

async function pushBranches(targets = repos) {
  const plans = await mapLimited(targets, operations.planPush);
  noteBlocked('Push', plans);
  const ready = plans.filter((plan) => !plan.blocked);
  if (ready.length === 0) {
    vscode.window.showInformationMessage('Nothing to push.', 'Show details').then((choice) => {
      if (choice) {
        output.show(true);
      }
    });
    return;
  }
  const baseBranch = settings().get('baseBranch');
  const isDirectPush = (plan) => plan.isDefault || plan.branch === baseBranch;
  const describePlan = (plan) => [
    `${plan.branch} → ${plan.target}`,
    plural(plan.commits, 'commit'),
    plan.isNew ? 'new remote branch' : undefined,
    isDirectPush(plan) ? 'DIRECT PUSH TO BASE BRANCH' : undefined,
    plan.replacedUpstream ? `upstream changes from ${plan.replacedUpstream}` : undefined,
    plan.changes ? `${plan.changes} uncommitted (not pushed)` : undefined,
  ].filter(Boolean).join(' · ');
  const picked = await pickRepos('Push', ready.map((plan) => ({
    label: plan.repo.name,
    description: describePlan(plan),
    picked: plan.commits > 0 && !isDirectPush(plan),
    plan,
  })));
  if (!picked) {
    return;
  }
  const withPullRequest = 'Push and create PR';
  const choice = await vscode.window.showWarningMessage(
    `Push ${picked.length === 1 ? '1 repository' : `${picked.length} repositories`}?`,
    { modal: true, detail: picked.map((item) => `${item.label}: ${item.description}`).join('\n') },
    'Push',
    withPullRequest,
  );
  if (!choice) {
    return;
  }
  const selected = picked.map((item) => item.plan);
  let target;
  if (choice === withPullRequest) {
    // Asked before pushing, so that cancelling here leaves everything unpushed.
    target = await pickTargetBranch(selected.map((plan) => plan.repo));
    if (!target) {
      return;
    }
  }
  const results = await report('Push', selected, operations.push);
  if (target) {
    const pushed = results.filter((result) => result.status === 'done').map((result) => result.repo.path);
    await openPullRequests(selected.filter((plan) => pushed.includes(plan.repo.path)), target);
  }
}

async function pickTargetBranch(targets) {
  const remoteBranches = async () => (await branchIndex(targets))
    .filter((branch) => branch.remote)
    .map((branch) => ({
      label: withoutRemote(branch.name),
      description: targets.length > 1 ? `in ${branch.repos.size} of ${targets.length} repos` : undefined,
    }));
  const picked = await vscode.window.showQuickPick(remoteBranches(), {
    title: 'Target branch of the pull request (Esc cancels the push)',
    placeHolder: 'Branch to merge into',
    ignoreFocusOut: true,
  });
  return picked ? picked.label : undefined;
}

async function openPullRequests(plans, target) {
  if (plans.length === 0) {
    return;
  }
  const hosts = settings().get('pullRequestHosts');
  const results = await mapLimited(plans, (plan) => operations.pullRequest(
    plan.repo,
    plan.remote,
    plan.branch,
    target,
    hosts,
  ));
  output.appendLine(`\n[${new Date().toLocaleTimeString()}] Pull requests into ${target}`);
  results.forEach((result) => {
    output.appendLine(`  ${STATUS_ICONS[result.status]}  ${result.repo.name}  ${result.detail}`);
  });
  const pages = results.filter((result) => result.url);
  for (const page of pages) {
    // A string keeps the query as written; a Uri object would encode it again.
    await vscode.env.openExternal(page.url);
  }
  const skippedCount = results.length - pages.length;
  if (skippedCount > 0) {
    output.show(true);
    vscode.window.showWarningMessage(`No pull request for ${plural(skippedCount, 'repo')}, see the results.`);
  }
}

async function branchIndex(targets) {
  const perRepo = await mapLimited(targets, async (repo) => ({
    repo,
    branch: readHeadBranch(repo.path),
    known: await operations.branches(repo),
    main: settings().get('baseBranch') || await operations.defaultBranch(repo),
  }));
  const index = new Map();
  const entry = (name, remote) => {
    const key = `${remote ? 'remote' : 'local'}:${name}`;
    if (!index.has(key)) {
      index.set(key, {
        name, remote, repos: new Set(), current: 0,
      });
    }
    return index.get(key);
  };
  const mainBranches = new Set(perRepo.map(({ main }) => main));
  perRepo.forEach(({ repo, branch, known }) => {
    known.local.forEach((name) => entry(name, false).repos.add(repo.name));
    known.remote.forEach((name) => entry(name, true).repos.add(repo.name));
    if (branch && known.local.includes(branch)) {
      entry(branch, false).current += 1;
    }
  });
  const isMain = (branch) => mainBranches.has(branch.remote ? withoutRemote(branch.name) : branch.name);
  const rank = (branch) => (isMain(branch) ? 1000 : 0) + branch.current * 10 + branch.repos.size;
  return [...index.values()].sort((first, second) => Number(first.remote) - Number(second.remote)
    || rank(second) - rank(first)
    || first.name.localeCompare(second.name));
}

const describeBranch = (branch) => [
  branch.repos.size === 1 ? [...branch.repos][0] : `${branch.repos.size} repos`,
  branch.current ? `current in ${branch.current}` : undefined,
].filter(Boolean).join(' · ');

const branchItem = (branch) => ({
  label: `${branch.remote ? '$(cloud)' : '$(git-branch)'} ${branch.name}`,
  description: describeBranch(branch),
  branch,
});

async function mergeBranch(targets = repos, chosenSource) {
  let source = chosenSource;
  if (!source) {
    const picked = await vscode.window.showQuickPick(
      branchIndex(targets).then((list) => list.map(branchItem)),
      { title: 'Merge into the current branch', placeHolder: 'Branch to merge' },
    );
    if (!picked) {
      return;
    }
    source = picked.branch.name;
  }
  const plans = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Checking merge of ${source}` },
    () => mapLimited(targets, async (repo) => {
      const known = await operations.branches(repo);
      if (known.remote.includes(source)) {
        const fetched = await operations.fetch(repo);
        if (fetched.status === 'failed') {
          return { repo, blocked: `fetch failed: ${fetched.detail}` };
        }
      }
      return operations.planMerge(repo, source);
    }),
  );
  noteBlocked(`Merge ${source}`, plans);
  const ready = plans.filter((plan) => !plan.blocked);
  if (ready.length === 0) {
    vscode.window.showInformationMessage(`Nothing to merge from ${source}.`, 'Show details').then((choice) => {
      if (choice) {
        output.show(true);
      }
    });
    return;
  }
  const picked = await pickRepos(`Merge ${source} into`, ready.map((plan) => ({
    label: plan.repo.name,
    description: [
      `${source} → ${plan.branch}`,
      plural(plan.commits, 'commit'),
      plan.conflicts.length ? `WILL CONFLICT in ${plural(plan.conflicts.length, 'file')}` : 'no conflicts',
      plan.changes ? `${plan.changes} uncommitted` : undefined,
    ].filter(Boolean).join(' · '),
    detail: plan.conflicts.length ? plan.conflicts.join(', ') : undefined,
    picked: plan.conflicts.length === 0,
    plan,
  })));
  if (!picked) {
    return;
  }
  const approved = await confirm(
    `Merge ${source} into ${picked.length === 1 ? '1 repository' : `${picked.length} repositories`}?`,
    picked.map((item) => `${item.label}: ${item.description}`),
    'Merge',
  );
  if (approved) {
    await report(`Merge ${source}`, picked.map((item) => item.plan), operations.merge);
  }
}

async function abortMerges(targets) {
  const approved = await confirm(
    'Abort the merge?',
    targets.map((repo) => `${repo.name}: conflict resolutions made so far are lost`),
    'Abort merge',
  );
  if (approved) {
    await report('Abort merge', targets, operations.abortMerge);
  }
}

function describe(current) {
  if (current.error) {
    return current.error;
  }
  return [
    current.branch || 'detached HEAD',
    current.ahead ? `↑${current.ahead}` : undefined,
    current.behind ? `↓${current.behind}` : undefined,
    current.changes ? `● ${current.changes}` : undefined,
    current.merging ? 'MERGING' : undefined,
  ].filter(Boolean).join('  ');
}

async function showActions(title, items) {
  const picked = await vscode.window.showQuickPick(items, { title, matchOnDescription: true });
  if (picked) {
    await picked.run();
  }
}

const reposHaving = (branch) => repos.filter((repo) => branch.repos.has(repo.name));

const localNameOf = (branch) => (branch.remote ? withoutRemote(branch.name) : branch.name);

function branchMenu(branch) {
  const targets = reposHaving(branch);
  const localName = localNameOf(branch);
  return showActions(`${branch.name} (${plural(targets.length, 'repo')})`, [
    {
      label: '$(check) Checkout',
      description: 'in every repository that has it',
      run: () => checkoutBranch(localName),
    },
    {
      label: '$(sync) Update',
      description: branch.remote ? 'fetch this branch only' : 'fetch and fast-forward, without checking it out',
      run: () => updateBranch(branch.name, targets, branch.remote),
    },
    {
      label: '$(git-merge) Merge into current branch…',
      run: () => mergeBranch(targets, branch.name),
    },
  ]);
}

function repoMenu(current) {
  const { repo } = current;
  const items = [
    {
      label: '$(check) Checkout…',
      run: async () => {
        const picked = await pickRepoBranch(repo, `Checkout in ${repo.name}`);
        if (picked) {
          await checkoutBranch(picked.remote ? withoutRemote(picked.label) : picked.label, [repo]);
        }
      },
    },
    { label: '$(sync) Update', run: () => updateAll([repo]) },
    {
      label: '$(sync) Update another branch…',
      run: async () => {
        const picked = await pickRepoBranch(repo, `Update in ${repo.name}`, current.branch);
        if (picked) {
          await updateBranch(picked.label, [repo], picked.remote);
        }
      },
    },
    { label: '$(add) New branch…', run: () => newBranch([repo]) },
    { label: '$(repo-push) Push…', run: () => pushBranches([repo]) },
    { label: '$(git-merge) Merge…', run: () => mergeBranch([repo]) },
  ];
  if (current.merging) {
    items.push({ label: '$(discard) Abort merge…', run: () => abortMerges([repo]) });
  }
  return showActions(`${repo.name}: ${describe(current)}`, items);
}

async function menuItems() {
  const [states, list] = await Promise.all([collectStates(repos), branchIndex(repos)]);
  const merging = states.filter((current) => current.merging).map((current) => current.repo);
  const items = [
    separator('All repositories'),
    { label: '$(sync) Update all', description: 'fetch and fast-forward', run: () => updateAll() },
    { label: '$(cloud-download) Fetch all', run: () => fetchAll() },
    { label: '$(add) New branch…', run: () => newBranch() },
    { label: '$(repo-push) Push…', run: () => pushBranches() },
    { label: '$(git-merge) Merge…', run: () => mergeBranch() },
    { label: '$(output) Show results', run: () => output.show(true) },
    { label: '$(refresh) Rescan repositories', run: () => loadRepos() },
  ];
  if (merging.length > 0) {
    items.push({
      label: '$(discard) Abort merge…',
      description: merging.map((repo) => repo.name).join(', '),
      run: () => abortMerges(merging),
    });
  }
  items.push(separator('Repositories'));
  states.forEach((current) => items.push({
    label: `$(repo) ${current.repo.name}`,
    description: describe(current),
    run: () => repoMenu(current),
  }));
  [['Local branches', false], ['Remote branches', true]].forEach(([title, remote]) => {
    items.push(separator(title));
    list
      .filter((branch) => branch.remote === remote)
      .forEach((branch) => items.push({ ...branchItem(branch), run: () => branchMenu(branch) }));
  });
  return items;
}

async function openMenu() {
  if (repos.length === 0) {
    loadRepos();
  }
  if (repos.length === 0) {
    vscode.window.showInformationMessage('No git repositories found in this workspace.');
    return;
  }
  await showActions('Git branches', menuItems());
}

async function repositoryEntries() {
  const states = await collectStates(repos);
  return states.map((current) => createEntry({
    id: current.repo.path,
    label: current.repo.name,
    description: describe(current),
    icon: current.merging || current.error ? 'warning' : 'repo',
    contextValue: 'repository',
  }, { repo: current.repo, run: () => repoMenu(current) }));
}

async function branchEntries() {
  const list = await branchIndex(repos);
  const toEntry = (branch) => createEntry({
    id: `${branch.remote ? 'remote' : 'local'}:${branch.name}`,
    label: branch.name,
    description: describeBranch(branch),
    icon: branch.remote ? 'cloud' : 'git-branch',
    contextValue: branch.remote ? 'remoteBranch' : 'localBranch',
  }, { branch, run: () => branchMenu(branch) });
  return [['Local', false], ['Remote', true]].map(([title, remote]) => createGroup(
    title,
    list.filter((branch) => branch.remote === remote).map(toEntry),
  ));
}

function activate(context) {
  const configuredGit = vscode.workspace.getConfiguration('git').get('path');
  operations = createOperations(createGit(typeof configuredGit === 'string' && configuredGit ? configuredGit : 'git'));
  output = vscode.window.createOutputChannel('Multi-Repo Git');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
  statusBar.command = 'multiRepoGit.menu';
  statusBar.name = 'Multi-Repo Git';

  const commands = {
    menu: openMenu,
    updateAll: () => updateAll(),
    fetchAll: () => fetchAll(),
    newBranch: () => newBranch(),
    push: () => pushBranches(),
    merge: () => mergeBranch(),
    refresh: () => loadRepos(),
    openEntry: (entry) => entry.run(),
    repoUpdate: (entry) => updateAll([entry.repo]),
    repoPush: (entry) => pushBranches([entry.repo]),
    branchUpdate: (entry) => updateBranch(entry.branch.name, reposHaving(entry.branch), entry.branch.remote),
    branchCheckout: (entry) => checkoutBranch(localNameOf(entry.branch)),
    branchMerge: (entry) => mergeBranch(reposHaving(entry.branch), entry.branch.name),
  };
  Object.entries(commands).forEach(([name, handler]) => {
    context.subscriptions.push(vscode.commands.registerCommand(`multiRepoGit.${name}`, handler));
  });

  views = [
    createListView('multiRepoGit.repositories', repositoryEntries),
    createListView('multiRepoGit.branches', branchEntries),
  ];

  context.subscriptions.push(
    ...views,
    output,
    statusBar,
    vscode.window.onDidChangeActiveTextEditor(scheduleRefresh),
    vscode.window.onDidChangeWindowState(() => {
      scheduleRefresh();
      scheduleViewRefresh();
    }),
    vscode.workspace.onDidSaveTextDocument(scheduleViewRefresh),
    vscode.workspace.onDidChangeWorkspaceFolders(loadRepos),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('multiRepoGit')) {
        loadRepos();
      }
    }),
    { dispose: () => watchers.forEach((watcher) => watcher.close()) },
  );
  loadRepos();
}

function deactivate() {
  clearTimeout(refreshTimer);
  clearTimeout(viewTimer);
}

module.exports = { activate, deactivate };
