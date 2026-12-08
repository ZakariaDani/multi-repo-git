const fs = require('fs');
const path = require('path');

function discoverRepos(roots, depth, excludedNames) {
  const excluded = new Set(excludedNames);
  const found = new Map();

  const visit = (folder, level) => {
    if (fs.existsSync(path.join(folder, '.git'))) {
      found.set(path.resolve(folder), path.basename(folder));
    }
    if (level >= depth) {
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch (error) {
      return;
    }
    entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !excluded.has(entry.name))
      .forEach((entry) => visit(path.join(folder, entry.name), level + 1));
  };

  roots.forEach((root) => visit(root, 0));

  const names = [...found.values()];
  const isShared = (name) => names.indexOf(name) !== names.lastIndexOf(name);

  return [...found]
    .map(([repoPath, name]) => ({
      // Names identify repositories in the menus, so repeated folder names get their parent.
      name: isShared(name) ? `${path.basename(path.dirname(repoPath))}/${name}` : name,
      path: repoPath,
    }))
    .sort((first, second) => first.name.localeCompare(second.name));
}

function gitDirectory(repoPath) {
  const dotGit = path.join(repoPath, '.git');
  if (fs.statSync(dotGit).isDirectory()) {
    return dotGit;
  }
  const pointer = fs.readFileSync(dotGit, 'utf8').replace(/^gitdir:\s*/, '').trim();
  return path.resolve(repoPath, pointer);
}

/** Reads HEAD from disk so the status bar can refresh without starting git. */
function readHeadBranch(repoPath) {
  try {
    const head = fs.readFileSync(path.join(gitDirectory(repoPath), 'HEAD'), 'utf8').trim();
    const match = head.match(/^ref: refs\/heads\/(.+)$/);
    return match ? match[1] : head.slice(0, 8);
  } catch (error) {
    return undefined;
  }
}

module.exports = { discoverRepos, gitDirectory, readHeadBranch };
