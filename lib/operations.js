const { newPullRequestPage } = require('./pull-requests');

// Passed to createBranch to cut from whatever each remote uses as its main branch.
const DEFAULT_BRANCH = Symbol('default branch');

const done = (repo, detail) => ({ repo, status: 'done', detail });
const skipped = (repo, detail) => ({ repo, status: 'skipped', detail });
const conflict = (repo, detail) => ({ repo, status: 'conflict', detail });
const failed = (repo, detail) => ({ repo, status: 'failed', detail });

const reason = (result) => {
  if (result.stderr.includes('Permission denied (publickey')) {
    return 'SSH login failed: add your key to an SSH agent (see the README)';
  }
  if (/Authentication failed|could not read (Username|Password)/.test(result.stderr)) {
    return 'HTTPS login failed: set up a git credential helper, or sign in once from a terminal';
  }
  return (result.stderr || result.stdout || `git exited with ${result.code}`)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('hint:'))
    .join(' | ');
};

// A remote can publish a branch whose name git would read as a command line option.
const looksLikeOption = (name) => name.startsWith('-');

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function createOperations(git) {
  const refExists = async (repo, ref) => (await git(repo.path, ['rev-parse', '--verify', '--quiet', ref])).code === 0;

  const countCommits = async (repo, ...range) => {
    const result = await git(repo.path, ['rev-list', '--count', ...range]);
    return result.code === 0 ? Number(result.stdout) : 0;
  };

  async function state(repo) {
    const result = await git(repo.path, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=normal']);
    if (result.code !== 0) {
      return { repo, error: reason(result), changes: 0, ahead: 0, behind: 0 };
    }
    const lines = result.stdout.split('\n');
    const header = (key) => {
      const line = lines.find((candidate) => candidate.startsWith(`# ${key} `));
      return line ? line.slice(key.length + 3) : undefined;
    };
    const head = header('branch.head');
    const divergence = (header('branch.ab') || '+0 -0').match(/\+(\d+) -(\d+)/);
    return {
      repo,
      branch: head === '(detached)' ? undefined : head,
      upstream: header('branch.upstream'),
      ahead: Number(divergence[1]),
      behind: Number(divergence[2]),
      changes: lines.filter((line) => line && !line.startsWith('#')).length,
      merging: await refExists(repo, 'MERGE_HEAD'),
    };
  }

  /** Lists local branches as "name" and remote ones as "remote/name". */
  async function branches(repo) {
    const result = await git(repo.path, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    const local = [];
    const remote = [];
    result.stdout.split('\n').forEach((ref) => {
      if (ref.startsWith('refs/heads/')) {
        const name = ref.slice('refs/heads/'.length);
        if (!looksLikeOption(name)) {
          local.push(name);
        }
      } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
        const name = ref.slice('refs/remotes/'.length);
        if (!name.split('/').slice(1).join('/').startsWith('-')) {
          remote.push(name);
        }
      }
    });
    return { local, remote };
  }

  async function remoteName(repo, branch) {
    const configured = branch ? await git(repo.path, ['config', '--get', `branch.${branch}.remote`]) : undefined;
    if (configured && configured.code === 0 && configured.stdout !== '.') {
      return configured.stdout;
    }
    const remotes = (await git(repo.path, ['remote'])).stdout.split('\n').filter(Boolean);
    return remotes.includes('origin') ? 'origin' : remotes[0];
  }

  /**
   * The branch the remote treats as its main one. The local copy of that answer is not refreshed
   * by fetching, so fromServer asks the remote and falls back to the copy when it cannot.
   */
  async function defaultBranch(repo, { fromServer = false } = {}) {
    const remote = await remoteName(repo);
    if (!remote) {
      return undefined;
    }
    if (fromServer) {
      const answer = await git(repo.path, ['ls-remote', '--symref', remote, 'HEAD']);
      const match = answer.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m);
      if (match) {
        return match[1];
      }
    }
    const head = await git(repo.path, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]);
    return head.code === 0 ? head.stdout.slice(`refs/remotes/${remote}/`.length) : undefined;
  }

  async function isValidBranchName(repo, name) {
    return !name.startsWith('-') && (await git(repo.path, ['check-ref-format', '--branch', name])).code === 0;
  }

  async function remotesHaving(repo, branch) {
    const remotes = (await git(repo.path, ['remote'])).stdout.split('\n').filter(Boolean);
    const found = await Promise.all(remotes.map((remote) => refExists(repo, `refs/remotes/${remote}/${branch}`)));
    return remotes.filter((remote, index) => found[index]);
  }

  async function checkout(repo, branch) {
    if (looksLikeOption(branch)) {
      return skipped(repo, `${branch} is not a usable branch name`);
    }
    const current = await state(repo);
    if (current.branch === branch) {
      return skipped(repo, `already on ${branch}`);
    }
    let args;
    if (await refExists(repo, `refs/heads/${branch}`)) {
      args = ['switch', '--no-guess', branch];
    } else {
      const preferred = await remoteName(repo);
      const having = await remotesHaving(repo, branch);
      if (having.length === 0) {
        return skipped(repo, `no branch ${branch}, stays on ${current.branch || 'detached HEAD'}`);
      }
      if (!having.includes(preferred) && having.length > 1) {
        return skipped(repo, `${branch} is on several remotes (${having.join(', ')}), check it out yourself`);
      }
      const remote = having.includes(preferred) ? preferred : having[0];
      args = ['switch', '--create', branch, '--track', `${remote}/${branch}`];
    }
    const result = await git(repo.path, args);
    return result.code === 0 ? done(repo, `switched to ${branch}`) : failed(repo, reason(result));
  }

  async function fetch(repo) {
    if (!(await remoteName(repo))) {
      return skipped(repo, 'no remote');
    }
    const result = await git(repo.path, ['fetch', '--all']);
    return result.code === 0 ? done(repo, 'fetched') : failed(repo, reason(result));
  }

  async function update(repo) {
    const fetched = await fetch(repo);
    if (fetched.status !== 'done') {
      return fetched;
    }
    const current = await state(repo);
    if (!current.branch) {
      return skipped(repo, 'detached HEAD');
    }
    if (current.merging) {
      return skipped(repo, 'a merge is in progress');
    }
    if (!current.upstream) {
      return skipped(repo, `${current.branch} has no upstream`);
    }
    if (!(await refExists(repo, '@{upstream}'))) {
      return skipped(repo, `${current.upstream} is not on the remote`);
    }
    return fastForward(repo, current.branch, 'HEAD', '@{upstream}', ['merge', '--ff-only', '@{upstream}']);
  }

  async function fastForward(repo, branch, local, upstream, command) {
    const ahead = await countCommits(repo, `${upstream}..${local}`);
    const behind = await countCommits(repo, `${local}..${upstream}`);
    if (behind === 0) {
      return skipped(repo, `${branch} is up to date`);
    }
    if (ahead > 0) {
      return skipped(repo, `${branch} has diverged (${ahead} ahead, ${behind} behind), merge it yourself`);
    }
    const result = await git(repo.path, command);
    return result.code === 0
      ? done(repo, `${branch} received ${plural(behind, 'commit')}`)
      : failed(repo, reason(result));
  }

  /** Brings a local branch up to date with its upstream, whether or not it is checked out. */
  async function updateBranch(repo, branch) {
    if ((await state(repo)).branch === branch) {
      return update(repo);
    }
    const local = `refs/heads/${branch}`;
    if (!(await refExists(repo, local))) {
      return skipped(repo, `no local branch ${branch}`);
    }
    const fetched = await fetch(repo);
    if (fetched.status !== 'done') {
      return fetched;
    }
    const upstream = (await git(repo.path, ['for-each-ref', '--format=%(upstream)', local])).stdout;
    if (!upstream) {
      return skipped(repo, `${branch} has no upstream`);
    }
    if (!(await refExists(repo, upstream))) {
      return skipped(repo, `${upstream.replace(/^refs\/(remotes|heads)\//, '')} is not on the remote`);
    }
    // Fetching from the repository itself moves the branch without a checkout, and only forward.
    return fastForward(repo, branch, local, upstream, ['fetch', '.', `${upstream}:${local}`]);
  }

  /** Refreshes one remote branch, given as "remote/name". No local branch changes. */
  async function fetchBranch(repo, remoteBranch) {
    if (!(await branches(repo)).remote.includes(remoteBranch)) {
      return skipped(repo, `no ${remoteBranch}`);
    }
    const slash = remoteBranch.indexOf('/');
    const ref = `refs/remotes/${remoteBranch}`;
    const before = (await git(repo.path, ['rev-parse', ref])).stdout;
    const refspec = `refs/heads/${remoteBranch.slice(slash + 1)}`;
    const result = await git(repo.path, ['fetch', remoteBranch.slice(0, slash), refspec]);
    if (result.code !== 0) {
      return result.stderr.includes("couldn't find remote ref")
        ? skipped(repo, `${remoteBranch} was deleted on the remote`)
        : failed(repo, reason(result));
    }
    const received = await countCommits(repo, `${before}..${ref}`);
    return received === 0
      ? skipped(repo, `${remoteBranch} is up to date`)
      : done(repo, `${remoteBranch} received ${plural(received, 'commit')}`);
  }

  async function planPush(repo) {
    const current = await state(repo);
    const blocked = (why) => ({ repo, blocked: why });
    if (!current.branch) {
      return blocked('detached HEAD');
    }
    if (current.merging) {
      return blocked('a merge is in progress');
    }
    const { branch } = current;
    const remote = await remoteName(repo, branch);
    if (!remote) {
      return blocked('no remote');
    }
    const target = `${remote}/${branch}`;
    const published = await refExists(repo, `refs/remotes/${target}`);
    const commits = published
      ? await countCommits(repo, `refs/remotes/${target}..HEAD`)
      : await countCommits(repo, 'HEAD', '--not', `--remotes=${remote}`);
    if (published) {
      const behind = await countCommits(repo, `HEAD..refs/remotes/${target}`);
      if (commits === 0) {
        return blocked('nothing to push');
      }
      if (behind > 0) {
        return blocked(`${target} has ${plural(behind, 'new commit')}, update first`);
      }
    }
    return {
      repo,
      branch,
      remote,
      target,
      commits,
      isNew: !published,
      isDefault: branch === await defaultBranch(repo),
      // The same-named remote branch always wins over an upstream pointing elsewhere.
      replacedUpstream: current.upstream && current.upstream !== target ? current.upstream : undefined,
      changes: current.changes,
    };
  }

  async function push(plan) {
    const refspec = `refs/heads/${plan.branch}:refs/heads/${plan.branch}`;
    const result = await git(plan.repo.path, ['push', '--set-upstream', plan.remote, refspec]);
    if (result.code !== 0) {
      return failed(plan.repo, reason(result));
    }
    return done(plan.repo, `${plan.branch} pushed to ${plan.target} (${plural(plan.commits, 'commit')})`);
  }

  /** Describes the pull request page for a pushed branch. Nothing is sent to the server. */
  async function pullRequest(repo, remote, source, target, hosts) {
    if (source === target) {
      return skipped(repo, `${source} is already the target branch`);
    }
    if (!(await refExists(repo, `refs/remotes/${remote}/${target}`))) {
      return skipped(repo, `no ${target} on ${remote}`);
    }
    if (await countCommits(repo, `refs/remotes/${remote}/${target}..refs/remotes/${remote}/${source}`) === 0) {
      return skipped(repo, `${source} has no commits that ${target} lacks`);
    }
    const remoteUrl = (await git(repo.path, ['remote', 'get-url', remote])).stdout;
    const { url, problem } = newPullRequestPage(remoteUrl, source, target, hosts);
    return url ? { ...done(repo, url), url } : skipped(repo, problem);
  }

  async function planMerge(repo, source) {
    const current = await state(repo);
    const blocked = (why) => ({ repo, blocked: why });
    if (!current.branch) {
      return blocked('detached HEAD');
    }
    if (current.merging) {
      return blocked('a merge is already in progress');
    }
    const known = await branches(repo);
    if (!known.local.includes(source) && !known.remote.includes(source)) {
      return blocked(`no branch ${source}`);
    }
    const commits = await countCommits(repo, `HEAD..${source}`);
    if (commits === 0) {
      return blocked(`${current.branch} already contains ${source}`);
    }
    const trial = await git(repo.path, ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', source]);
    if (trial.code !== 0 && trial.code !== 1) {
      return blocked(reason(trial));
    }
    return {
      repo,
      source,
      branch: current.branch,
      commits,
      // The first line of the output is the tree id, the rest are conflicting files.
      conflicts: trial.code === 1 ? trial.stdout.split('\n').slice(1).filter(Boolean) : [],
      changes: current.changes,
    };
  }

  async function merge(plan) {
    const result = await git(plan.repo.path, ['merge', '--no-edit', plan.source]);
    if (result.code === 0) {
      return done(plan.repo, `${plan.source} merged into ${plan.branch} (${plural(plan.commits, 'commit')})`);
    }
    const unmerged = (await git(plan.repo.path, ['diff', '--name-only', '--diff-filter=U'])).stdout;
    if (unmerged) {
      return conflict(plan.repo, `resolve in ${plan.branch}: ${unmerged.split('\n').join(', ')}`);
    }
    return failed(plan.repo, reason(result));
  }

  async function abortMerge(repo) {
    if (!(await refExists(repo, 'MERGE_HEAD'))) {
      return skipped(repo, 'no merge in progress');
    }
    const result = await git(repo.path, ['merge', '--abort']);
    return result.code === 0 ? done(repo, 'merge aborted') : failed(repo, reason(result));
  }

  /**
   * Creates a branch from the remote copy of baseBranch (or DEFAULT_BRANCH), or from the current
   * commit when it is not given. The upstream is the same-named remote branch, never the base.
   */
  async function createBranch(repo, name, baseBranch) {
    if (!(await isValidBranchName(repo, name))) {
      return failed(repo, `${name} is not a valid branch name`);
    }
    if (await refExists(repo, `refs/heads/${name}`)) {
      return skipped(repo, `${name} already exists, use checkout`);
    }
    const remote = await remoteName(repo);
    let startPoint = 'HEAD';
    if (remote) {
      const fetched = await fetch(repo);
      if (fetched.status === 'failed') {
        return fetched;
      }
      if (await refExists(repo, `refs/remotes/${remote}/${name}`)) {
        return skipped(repo, `${name} already exists on ${remote}, use checkout`);
      }
    }
    if (baseBranch) {
      let base = baseBranch;
      if (base === DEFAULT_BRANCH) {
        base = await defaultBranch(repo, { fromServer: true });
        if (!base) {
          return skipped(repo, 'cannot tell which is the default branch');
        }
      }
      startPoint = `${remote}/${base}`;
      if (!remote || !(await refExists(repo, `refs/remotes/${startPoint}`))) {
        return skipped(repo, `no ${base} on the remote`);
      }
    }
    const created = await git(repo.path, ['switch', '--create', name, '--no-track', startPoint]);
    if (created.code !== 0) {
      return failed(repo, reason(created));
    }
    if (remote) {
      await git(repo.path, ['config', `branch.${name}.remote`, remote]);
      await git(repo.path, ['config', `branch.${name}.merge`, `refs/heads/${name}`]);
    }
    return done(repo, `created ${name} from ${startPoint}`);
  }

  return {
    state,
    branches,
    defaultBranch,
    isValidBranchName,
    checkout,
    fetch,
    update,
    updateBranch,
    fetchBranch,
    planPush,
    push,
    pullRequest,
    planMerge,
    merge,
    abortMerge,
    createBranch,
  };
}

/** Runs the task on every item, a few at a time, keeping the input order. */
async function mapLimited(items, task, limit = 6) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

module.exports = {
  createOperations, mapLimited, plural, DEFAULT_BRANCH,
};
