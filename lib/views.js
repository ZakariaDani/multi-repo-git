const vscode = require('vscode');

/** A side bar list. load() returns entries or groups, each holding a tree item. */
function createListView(id, load) {
  const changed = new vscode.EventEmitter();
  const view = vscode.window.createTreeView(id, {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getTreeItem: (entry) => entry.item,
      getChildren: (entry) => (entry ? entry.children || [] : load()),
    },
  });
  return {
    refresh: () => changed.fire(),
    dispose: () => {
      view.dispose();
      changed.dispose();
    },
  };
}

function createEntry({
  id, label, description, icon, contextValue,
}, data) {
  const entry = { ...data };
  const item = new vscode.TreeItem(label);
  item.id = id;
  item.description = description;
  item.tooltip = `${label}\n${description}`;
  item.iconPath = new vscode.ThemeIcon(icon);
  item.contextValue = contextValue;
  item.command = { command: 'multiRepoGit.openEntry', title: 'Open', arguments: [entry] };
  entry.item = item;
  return entry;
}

function createGroup(label, children) {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
  item.id = `group:${label}`;
  item.description = String(children.length);
  return { item, children };
}

module.exports = { createListView, createEntry, createGroup };
