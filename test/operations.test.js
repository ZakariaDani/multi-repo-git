const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, beforeEach, test } = require('node:test');
const { createGit } = require('../lib/git');
const { createOperations, mapLimited, DEFAULT_BRANCH } = require('../lib/operations');
const { newPullRequestPage } = require('../lib/pull-requests');
const { discoverRepos, readHeadBranch } = require('../lib/repos');

const operations = createOperations(createGit());
const sandboxes = [];
const BASE = 'develop';

let sandbox;
let repo;
let colleague;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function commit(cwd, file, content) {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', `change ${file}`);
}

function clone(name) {
  const target = path.join(sandbox, name);
  git(sandbox, 'clone', '--config', 'core.autocrlf=false', 'remote.git', name);
  git(target, 'config', 'user.name', 'Test');
  git(target, 'config', 'user.email', 'test@example.com');
  return target;
}

const upstreamOf = (cwd, branch) => `${git(cwd, 'config', `branch.${branch}.remote`)}/${git(cwd, 'config', `branch.${branch}.merge`)}`;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-repo-git-'));
  sandboxes.push(sandbox);
  git(sandbox, 'init', '--bare', '--initial-branch', BASE, 'remote.git');
  colleague = clone('colleague');
  commit(colleague, 'file.txt', 'one\n');
  git(colleague, 'push', 'origin', BASE);
  repo = { name: 'work', path: clone('work') };
});

after(() => sandboxes.forEach((folder) => fs.rmSync(folder, { recursive: true, force: true })));

test('discovers repositories down to the given depth and skips excluded folders', () => {
  fs.mkdirSync(path.join(sandbox, 'node_modules', 'dependency', '.git'), { recursive: true });

  const found = discoverRepos([sandbox], 2, ['node_modules']);

  assert.deepEqual(found.map((item) => item.name), ['colleague', 'work']);
  assert.equal(readHeadBranch(repo.path), BASE);
});

test('repositories sharing a folder name stay distinct', () => {
  ['first', 'second'].forEach((parent) => {
    fs.mkdirSync(path.join(sandbox, parent, 'service', '.git'), { recursive: true });
  });

  const names = discoverRepos([sandbox], 2, []).map((item) => item.name);

  assert.deepEqual(names, ['colleague', 'first/service', 'second/service', 'work']);
});

test('checkout creates a tracking branch from the remote and skips unknown branches', async () => {
  git(colleague, 'switch', '-c', 'feature-1');
  git(colleague, 'push', 'origin', 'feature-1');
  await operations.fetch(repo);

  assert.equal((await operations.checkout(repo, 'feature-1')).status, 'done');
  assert.equal(upstreamOf(repo.path, 'feature-1'), 'origin/refs/heads/feature-1');
  assert.equal((await operations.checkout(repo, 'feature-1')).status, 'skipped');
  assert.equal((await operations.checkout(repo, 'missing')).status, 'skipped');
  assert.equal(readHeadBranch(repo.path), 'feature-1');
});

test('checkout finds a branch on another remote, and refuses to guess between several', async () => {
  ['fork.git', 'mirror.git'].forEach((name) => git(sandbox, 'init', '--bare', name));
  git(colleague, 'push', path.join(sandbox, 'fork.git'), `${BASE}:only-on-fork`, `${BASE}:on-both`);
  git(colleague, 'push', path.join(sandbox, 'mirror.git'), `${BASE}:on-both`);
  git(repo.path, 'remote', 'add', 'fork', path.join(sandbox, 'fork.git'));
  git(repo.path, 'remote', 'add', 'mirror', path.join(sandbox, 'mirror.git'));
  await operations.fetch(repo);

  const ambiguous = await operations.checkout(repo, 'on-both');
  assert.equal(ambiguous.status, 'skipped');
  assert.match(ambiguous.detail, /fork.*mirror/);

  assert.equal((await operations.checkout(repo, 'only-on-fork')).status, 'done');
  assert.equal(upstreamOf(repo.path, 'only-on-fork'), 'fork/refs/heads/only-on-fork');
});

test('checkout keeps local changes that would be overwritten', async () => {
  git(repo.path, 'switch', '-c', 'other');
  commit(repo.path, 'file.txt', 'other\n');
  git(repo.path, 'switch', BASE);
  fs.writeFileSync(path.join(repo.path, 'file.txt'), 'uncommitted\n');

  const result = await operations.checkout(repo, 'other');

  assert.equal(result.status, 'failed');
  assert.equal(fs.readFileSync(path.join(repo.path, 'file.txt'), 'utf8'), 'uncommitted\n');
});

test('update fast-forwards a branch that is only behind', async () => {
  commit(colleague, 'new.txt', 'new\n');
  git(colleague, 'push', 'origin', BASE);

  assert.equal((await operations.update(repo)).status, 'done');
  assert.equal(git(repo.path, 'rev-parse', 'HEAD'), git(colleague, 'rev-parse', 'HEAD'));
  assert.equal((await operations.update(repo)).status, 'skipped');
});

test('update leaves a diverged branch untouched', async () => {
  commit(colleague, 'theirs.txt', 'theirs\n');
  git(colleague, 'push', 'origin', BASE);
  commit(repo.path, 'mine.txt', 'mine\n');
  const before = git(repo.path, 'rev-parse', 'HEAD');

  const result = await operations.update(repo);

  assert.equal(result.status, 'skipped');
  assert.match(result.detail, /diverged/);
  assert.equal(git(repo.path, 'rev-parse', 'HEAD'), before);
});

test('a branch that is not checked out is fast-forwarded without touching the working copy', async () => {
  git(repo.path, 'switch', '-c', 'feature-6');
  fs.writeFileSync(path.join(repo.path, 'file.txt'), 'uncommitted\n');
  commit(colleague, 'new.txt', 'new\n');
  git(colleague, 'push', 'origin', BASE);

  assert.equal((await operations.updateBranch(repo, BASE)).status, 'done');
  assert.equal(git(repo.path, 'rev-parse', BASE), git(colleague, 'rev-parse', 'HEAD'));
  assert.equal(readHeadBranch(repo.path), 'feature-6');
  assert.equal(fs.readFileSync(path.join(repo.path, 'file.txt'), 'utf8'), 'uncommitted\n');
  assert.match((await operations.updateBranch(repo, BASE)).detail, /up to date/);
  assert.match((await operations.updateBranch(repo, 'feature-6')).detail, /no upstream/);
  assert.match((await operations.updateBranch(repo, 'missing')).detail, /no local branch/);
});

test('a diverged branch that is not checked out is left where it was', async () => {
  commit(repo.path, 'mine.txt', 'mine\n');
  const before = git(repo.path, 'rev-parse', BASE);
  git(repo.path, 'switch', '-c', 'feature-7');
  commit(colleague, 'theirs.txt', 'theirs\n');
  git(colleague, 'push', 'origin', BASE);

  const result = await operations.updateBranch(repo, BASE);

  assert.equal(result.status, 'skipped');
  assert.match(result.detail, /diverged/);
  assert.equal(git(repo.path, 'rev-parse', BASE), before);
});

test('updating a remote branch fetches it and leaves local branches alone', async () => {
  const before = git(repo.path, 'rev-parse', BASE);
  commit(colleague, 'new.txt', 'new\n');
  git(colleague, 'push', 'origin', BASE);

  assert.equal((await operations.fetchBranch(repo, `origin/${BASE}`)).status, 'done');
  assert.equal(git(repo.path, 'rev-parse', `origin/${BASE}`), git(colleague, 'rev-parse', 'HEAD'));
  assert.equal(git(repo.path, 'rev-parse', BASE), before);
  assert.match((await operations.fetchBranch(repo, `origin/${BASE}`)).detail, /up to date/);
  assert.match((await operations.fetchBranch(repo, 'origin/missing')).detail, /no origin\/missing/);
});

test('updating a remote branch that was deleted is reported, not failed', async () => {
  git(colleague, 'push', 'origin', `${BASE}:feature-8`);
  await operations.fetch(repo);
  git(colleague, 'push', 'origin', '--delete', 'feature-8');

  const result = await operations.fetchBranch(repo, 'origin/feature-8');

  assert.equal(result.status, 'skipped');
  assert.match(result.detail, /deleted/);
});

const pageFor = (remote, hosts) => newPullRequestPage(remote, 'feature/a', 'main', hosts).url;

function assertPages(expected, remotes, hosts) {
  remotes.forEach((remote) => assert.equal(pageFor(remote, hosts), expected, remote));
}

test('builds the pull request page for the public hosts from every form of remote', () => {
  assertPages('https://github.com/team/app/compare/main...feature/a?expand=1', [
    'git@github.com:team/app.git',
    'ssh://git@ssh.github.com:443/team/app.git',
    'https://github.com/team/app',
  ]);
  assertPages('https://gitlab.com/group/sub/app/-/merge_requests/new'
    + '?merge_request%5Bsource_branch%5D=feature/a&merge_request%5Btarget_branch%5D=main', [
    'git@gitlab.com:group/sub/app.git',
    'https://gitlab.com/group/sub/app.git',
  ]);
  assertPages('https://bitbucket.org/team/app/pull-requests/new?source=feature/a&dest=main', [
    'git@bitbucket.org:team/app.git',
    'git@ssh.bitbucket.org:team/app.git',
    'ssh://git@altssh.bitbucket.org:443/team/app.git',
    'https://someone@bitbucket.org/team/app.git',
  ]);
  assertPages('https://dev.azure.com/org/My%20Project/_git/app/pullrequestcreate?sourceRef=feature/a&targetRef=main', [
    'git@ssh.dev.azure.com:v3/org/My%20Project/app',
    'https://org@dev.azure.com/org/My%20Project/_git/app',
    'https://org.visualstudio.com/My%20Project/_git/app',
    'org@vs-ssh.visualstudio.com:v3/org/My%20Project/app',
  ]);
  assertPages('https://codeberg.org/team/app/compare/main...feature/a', ['git@codeberg.org:team/app.git']);
});

test('self-hosted servers are mapped by the setting, with their web port and without credentials', () => {
  const hosts = {
    'git.example.com': 'gitlab',
    'code.example.com': 'bitbucket-server',
    'other.example.com': 'https://{host}/{owner}/{repo}/review?from={source}&into={target}',
  };

  assert.match(pageFor('git@git.example.com:team/app.git', hosts), /^https:\/\/git\.example\.com\/team\/app\/-\/merge_requests/);
  assert.match(pageFor('http://user:secret@git.example.com:8080/team/app.git', hosts), /^http:\/\/git\.example\.com:8080\/team\/app\//);
  assertPages('https://code.example.com/projects/KEY/repos/app/pull-requests?create'
    + '&sourceBranch=refs/heads/feature/a&targetBranch=refs/heads/main', [
    'ssh://git@code.example.com:7999/KEY/app.git',
    'https://code.example.com/scm/KEY/app.git',
  ], hosts);
  assert.match(pageFor('https://code.example.com/bitbucket/scm/~jo/app.git', hosts), /\/bitbucket\/users\/jo\/repos\/app\//);
  assert.equal(
    pageFor('git@other.example.com:team/app.git', hosts),
    'https://other.example.com/team/app/review?from=feature/a&into=main',
  );
});

test('unknown hosts and local remotes give a reason instead of a guessed page', () => {
  ['git@git.unknown.com:team/app.git', 'git@evilgithub.com:team/app.git'].forEach((remote) => {
    assert.match(newPullRequestPage(remote, 'a', 'main').problem, /pullRequestHosts/);
  });
  ['C:\\repos\\app.git', '../app.git', 'file:///repos/app.git'].forEach((remote) => {
    assert.match(newPullRequestPage(remote, 'a', 'main').problem, /not a web server/);
  });
  assert.match(newPullRequestPage('git@github.com:team/app.git', 'a&b#c', 'main').url, /\.\.\.a%26b%23c\?/);
});

test('a pull request is offered only when the pushed branch adds something to the target', async () => {
  git(repo.path, 'switch', '-c', 'feature-10');
  commit(repo.path, 'feature.txt', 'feature\n');
  await operations.push(await operations.planPush(repo));

  assert.match((await operations.pullRequest(repo, 'origin', 'feature-10', 'feature-10')).detail, /already the target/);
  assert.match((await operations.pullRequest(repo, 'origin', 'feature-10', 'missing')).detail, /no missing/);
  assert.match((await operations.pullRequest(repo, 'origin', BASE, 'feature-10')).detail, /no commits/);
  assert.match((await operations.pullRequest(repo, 'origin', 'feature-10', BASE)).detail, /not a web server/);

  git(repo.path, 'config', 'remote.origin.url', 'git@bitbucket.org:team/service.git');
  const page = await operations.pullRequest(repo, 'origin', 'feature-10', BASE);
  assert.equal(page.url, `https://bitbucket.org/team/service/pull-requests/new?source=feature-10&dest=${BASE}`);
});

test("new branch can be cut from each remote's default branch, following a change on the server", async () => {
  assert.equal(await operations.defaultBranch(repo), BASE);

  git(colleague, 'switch', '-c', 'main');
  commit(colleague, 'main.txt', 'main\n');
  git(colleague, 'push', 'origin', 'main');
  git(path.join(sandbox, 'remote.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main');

  assert.equal((await operations.createBranch(repo, 'feature-12', DEFAULT_BRANCH)).detail, 'created feature-12 from origin/main');
  assert.equal(git(repo.path, 'rev-parse', 'HEAD'), git(colleague, 'rev-parse', 'HEAD'));
  assert.equal(upstreamOf(repo.path, 'feature-12'), 'origin/refs/heads/feature-12');
});

test('a push to the default branch is marked, and a repository without a remote has none', async () => {
  commit(repo.path, 'mine.txt', 'mine\n');
  assert.equal((await operations.planPush(repo)).isDefault, true);

  git(repo.path, 'switch', '-c', 'feature-13');
  assert.equal((await operations.planPush(repo)).isDefault, false);

  git(repo.path, 'remote', 'remove', 'origin');
  assert.equal(await operations.defaultBranch(repo), undefined);
  assert.match((await operations.createBranch(repo, 'feature-14', DEFAULT_BRANCH)).detail, /cannot tell/);
});

test('new branch is cut from the latest base and never tracks it', async () => {
  commit(colleague, 'latest.txt', 'latest\n');
  git(colleague, 'push', 'origin', BASE);

  const result = await operations.createBranch(repo, 'feature-2', BASE);

  assert.equal(result.status, 'done');
  assert.equal(git(repo.path, 'rev-parse', 'HEAD'), git(colleague, 'rev-parse', 'HEAD'));
  assert.equal(upstreamOf(repo.path, 'feature-2'), 'origin/refs/heads/feature-2');
  assert.match((await operations.update(repo)).detail, /not on the remote/);
  assert.equal((await operations.createBranch(repo, 'feature-2', BASE)).status, 'skipped');
  assert.equal((await operations.createBranch(repo, '-bad', BASE)).status, 'failed');
});

test('push publishes to the same-named branch even when the upstream is the base', async () => {
  git(repo.path, 'switch', '-c', 'feature-3', '--track', `origin/${BASE}`);
  commit(repo.path, 'feature.txt', 'feature\n');

  const plan = await operations.planPush(repo);
  assert.equal(plan.target, 'origin/feature-3');
  assert.equal(plan.commits, 1);
  assert.equal(plan.isNew, true);
  assert.equal(plan.replacedUpstream, `origin/${BASE}`);

  const baseBefore = git(colleague, 'ls-remote', 'origin', `refs/heads/${BASE}`);
  assert.equal((await operations.push(plan)).status, 'done');
  assert.equal(git(colleague, 'ls-remote', 'origin', `refs/heads/${BASE}`), baseBefore);
  assert.equal(upstreamOf(repo.path, 'feature-3'), 'origin/refs/heads/feature-3');
  assert.equal((await operations.planPush(repo)).blocked, 'nothing to push');
});

test('push is blocked or rejected when the remote moved, and never forced', async () => {
  commit(repo.path, 'mine.txt', 'mine\n');
  const stalePlan = await operations.planPush(repo);
  commit(colleague, 'theirs.txt', 'theirs\n');
  git(colleague, 'push', 'origin', BASE);

  assert.equal((await operations.push(stalePlan)).status, 'failed');
  assert.match(git(colleague, 'ls-remote', 'origin', `refs/heads/${BASE}`), new RegExp(git(colleague, 'rev-parse', 'HEAD')));
  await operations.fetch(repo);
  assert.match((await operations.planPush(repo)).blocked, /update first/);
});

test('merge plan predicts a clean merge and the merge applies it', async () => {
  git(repo.path, 'switch', '-c', 'feature-4');
  commit(repo.path, 'feature.txt', 'feature\n');
  commit(colleague, 'base.txt', 'base\n');
  git(colleague, 'push', 'origin', BASE);
  await operations.fetch(repo);

  const plan = await operations.planMerge(repo, `origin/${BASE}`);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.commits, 1);

  assert.equal((await operations.merge(plan)).status, 'done');
  assert.match((await operations.planMerge(repo, `origin/${BASE}`)).blocked, /already contains/);
});

test('merge plan predicts conflicts, and a conflicting merge can be aborted', async () => {
  git(repo.path, 'switch', '-c', 'feature-5');
  commit(repo.path, 'file.txt', 'mine\n');
  git(repo.path, 'switch', '-c', 'other', BASE);
  commit(repo.path, 'file.txt', 'theirs\n');
  git(repo.path, 'switch', 'feature-5');
  const before = git(repo.path, 'rev-parse', 'HEAD');

  const plan = await operations.planMerge(repo, 'other');
  assert.deepEqual(plan.conflicts, ['file.txt']);
  assert.equal(git(repo.path, 'status', '--porcelain'), '');

  assert.equal((await operations.merge(plan)).status, 'conflict');
  assert.equal((await operations.state(repo)).merging, true);
  assert.equal((await operations.planPush(repo)).blocked, 'a merge is in progress');

  assert.equal((await operations.abortMerge(repo)).status, 'done');
  assert.equal(git(repo.path, 'rev-parse', 'HEAD'), before);
});

test('state counts changes and reports a detached HEAD', async () => {
  fs.writeFileSync(path.join(repo.path, 'untracked.txt'), 'new\n');
  git(repo.path, 'checkout', '--detach');

  const current = await operations.state(repo);

  assert.equal(current.branch, undefined);
  assert.equal(current.changes, 1);
  assert.equal((await operations.update(repo)).detail, 'detached HEAD');
});

test('branch names that git would read as options are never passed on', async () => {
  const hostile = '--upload-pack=hostile';
  git(path.join(sandbox, 'remote.git'), 'update-ref', `refs/heads/${hostile}`, `refs/heads/${BASE}`);
  await operations.fetch(repo);
  git(repo.path, 'update-ref', `refs/heads/${hostile}`, 'HEAD');

  const known = await operations.branches(repo);
  assert.deepEqual(known.local, [BASE]);
  assert.deepEqual(known.remote, [`origin/${BASE}`]);
  assert.equal((await operations.checkout(repo, hostile)).status, 'skipped');
  assert.match((await operations.fetchBranch(repo, `origin/${hostile}`)).detail, /^no origin/);
  assert.match((await operations.planMerge(repo, hostile)).blocked, /no branch/);
});

test('mapLimited keeps the input order', async () => {
  const results = await mapLimited([30, 1, 10], (delay) => new Promise((resolve) => {
    setTimeout(() => resolve(delay), delay);
  }), 2);

  assert.deepEqual(results, [30, 1, 10]);
});
