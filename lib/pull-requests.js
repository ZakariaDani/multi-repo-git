const KNOWN_HOSTS = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket-cloud',
  'dev.azure.com': 'azure',
  'codeberg.org': 'gitea',
  'gitea.com': 'gitea',
};

// Hosts that only serve SSH, mapped to the host that serves the web pages.
const WEB_HOSTS = {
  'ssh.github.com': 'github.com',
  'altssh.gitlab.com': 'gitlab.com',
  'ssh.bitbucket.org': 'bitbucket.org',
  'altssh.bitbucket.org': 'bitbucket.org',
  'ssh.dev.azure.com': 'dev.azure.com',
  'vs-ssh.visualstudio.com': 'dev.azure.com',
};

const decodeSegment = (segment) => {
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    return segment;
  }
};

// Slashes are legal in these addresses, and branch names are easier to read with them.
const encodeBranch = (branch) => encodeURIComponent(branch).replace(/%2F/g, '/');

const encodePath = (segments) => segments.map(encodeURIComponent).join('/');

/** Splits a remote address into web protocol, host and path. Credentials are dropped. */
function parseRemote(remoteUrl) {
  let protocol = 'https:';
  let host;
  let hostname;
  let pathname;
  if (/^[a-z][a-z+.-]*:\/\//i.test(remoteUrl)) {
    let url;
    try {
      url = new URL(remoteUrl);
    } catch (error) {
      return undefined;
    }
    const isWeb = url.protocol === 'http:' || url.protocol === 'https:';
    if (!isWeb && url.protocol !== 'ssh:' && url.protocol !== 'git:') {
      return undefined;
    }
    protocol = isWeb ? url.protocol : protocol;
    hostname = url.hostname.toLowerCase();
    // An SSH port says nothing about where the web pages are.
    host = isWeb ? url.host.toLowerCase() : hostname;
    pathname = url.pathname;
  } else {
    const match = remoteUrl.match(/^(?:[^@/\\]+@)?([^:/\\]{2,}):(.+)$/);
    if (!match) {
      return undefined;
    }
    hostname = match[1].toLowerCase();
    host = hostname;
    pathname = match[2];
  }
  const segments = pathname.replace(/\/+$/, '').replace(/\.git$/, '').split('/').filter(Boolean)
    .map(decodeSegment);
  if (!hostname || segments.length === 0) {
    return undefined;
  }
  return {
    protocol, host, hostname, segments,
  };
}

function azureRepository({ hostname, segments }) {
  let parts = segments[0] === 'v3' ? segments.slice(1) : segments.filter((segment) => segment !== '_git');
  const legacy = hostname.match(/^([^.]+)\.visualstudio\.com$/);
  if (legacy && legacy[1] !== 'vs-ssh') {
    parts = [legacy[1], ...parts.filter((segment) => segment !== 'DefaultCollection')];
  }
  if (parts.length === 2) {
    // The project is left out of the address when the repository has the same name.
    parts = [parts[0], parts[1], parts[1]];
  }
  return parts.length === 3 ? parts : undefined;
}

function bitbucketServerRepository(segments) {
  const scm = segments.indexOf('scm');
  const context = scm >= 0 ? segments.slice(0, scm) : [];
  const [project, repository] = segments.slice(scm + 1);
  if (!project || !repository) {
    return undefined;
  }
  const owner = project.startsWith('~') ? ['users', project.slice(1)] : ['projects', project];
  return [...context, ...owner, 'repos', repository];
}

const BUILDERS = {
  github: ({ base, segments }, source, target) => (
    `${base}/${encodePath(segments)}/compare/${encodeBranch(target)}...${encodeBranch(source)}?expand=1`
  ),
  gitea: ({ base, segments }, source, target) => (
    `${base}/${encodePath(segments)}/compare/${encodeBranch(target)}...${encodeBranch(source)}`
  ),
  gitlab: ({ base, segments }, source, target) => (
    `${base}/${encodePath(segments)}/-/merge_requests/new`
    + `?merge_request%5Bsource_branch%5D=${encodeBranch(source)}`
    + `&merge_request%5Btarget_branch%5D=${encodeBranch(target)}`
  ),
  'bitbucket-cloud': ({ base, segments }, source, target) => (
    `${base}/${encodePath(segments)}/pull-requests/new?source=${encodeBranch(source)}&dest=${encodeBranch(target)}`
  ),
  'bitbucket-server': ({ base, segments }, source, target) => {
    const repository = bitbucketServerRepository(segments);
    return repository && `${base}/${repository.map(encodeURIComponent).join('/')}/pull-requests?create`
      + `&sourceBranch=${encodeBranch(`refs/heads/${source}`)}&targetBranch=${encodeBranch(`refs/heads/${target}`)}`;
  },
  azure: (remote, source, target) => {
    const parts = azureRepository(remote);
    if (!parts) {
      return undefined;
    }
    const [organization, project, repository] = parts.map(encodeURIComponent);
    return `https://dev.azure.com/${organization}/${project}/_git/${repository}/pullrequestcreate`
      + `?sourceRef=${encodeBranch(source)}&targetRef=${encodeBranch(target)}`;
  },
};

function fillTemplate(template, remote, source, target) {
  const values = {
    host: remote.host,
    path: encodePath(remote.segments),
    owner: encodePath(remote.segments.slice(0, -1)),
    repo: encodeURIComponent(remote.segments[remote.segments.length - 1]),
    source: encodeBranch(source),
    target: encodeBranch(target),
  };
  return template.replace(/\{(\w+)\}/g, (placeholder, name) => (name in values ? values[name] : placeholder));
}

/**
 * Finds the page that creates a pull request. Returns { url }, or { problem } when there is none.
 * hosts maps a host name to a server type or to an address template.
 */
function newPullRequestPage(remoteUrl, source, target, hosts = {}) {
  const parsed = parseRemote(remoteUrl);
  if (!parsed) {
    return { problem: 'the remote is not a web server' };
  }
  const webHost = WEB_HOSTS[parsed.hostname];
  const remote = { ...parsed, host: webHost || parsed.host };
  remote.base = `${remote.protocol}//${remote.host}`;
  const hostname = webHost || parsed.hostname;
  const configured = hosts[remote.host] || hosts[hostname];
  const type = configured
    || KNOWN_HOSTS[hostname]
    || (hostname.endsWith('.visualstudio.com') ? 'azure' : undefined);
  if (type && /^https?:\/\//.test(type)) {
    return { url: fillTemplate(type, remote, source, target) };
  }
  const url = BUILDERS[type] && BUILDERS[type](remote, source, target);
  if (url) {
    return { url };
  }
  return { problem: `no pull request page known for ${hostname}, set multiRepoGit.pullRequestHosts` };
}

module.exports = { newPullRequestPage };
