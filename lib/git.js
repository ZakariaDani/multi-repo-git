const { execFile } = require('child_process');

const LOCAL_TIMEOUT_MS = 120000;
const NETWORK_TIMEOUT_MS = 300000;
const NETWORK_COMMANDS = new Set(['fetch', 'push', 'ls-remote']);

function createGit(gitPath = 'git') {
  return function run(cwd, args) {
    const options = {
      cwd,
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
      timeout: NETWORK_COMMANDS.has(args[0]) ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS,
      // A prompt would hang forever with no terminal attached, so fail instead.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    };
    return new Promise((resolve) => {
      const child = execFile(gitPath, args, options, (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          code = typeof error.code === 'number' ? error.code : -1;
        }
        let errorText = stderr.trim();
        if (error && error.killed) {
          errorText = 'timed out';
        } else if (error && code === -1) {
          errorText = error.message;
        }
        resolve({ code, stdout: stdout.trim(), stderr: errorText });
      });
      child.stdin.end();
    });
  };
}

module.exports = { createGit };
