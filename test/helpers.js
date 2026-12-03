// Shared test helpers (no tests in this file).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'bin', 'scratch-that.js');
export const FIXTURES = path.join(ROOT, 'test', 'fixtures');

// Every temp folder a test file makes lives under one root per process,
// removed when the process exits (made writable first, since some tests
// leave folders at mode 000).
let tmpRoot = null;
function root() {
  if (!tmpRoot) {
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-that-test-')));
    process.on('exit', () => {
      if (process.platform !== 'win32') spawnSync('chmod', ['-R', 'u+rwx', tmpRoot]);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
  }
  return tmpRoot;
}

export function tmpDir(prefix = 'd-') {
  return fs.mkdtempSync(path.join(root(), prefix));
}

export function g(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A repo with one commit, a .gitignore, and a staged-but-uncommitted file. */
export function makeRepo({ commit = true } = {}) {
  const dir = tmpDir();
  g(dir, 'init', '-q', '-b', 'main');
  write(dir, '.gitignore', 'node_modules/\n*.log\n');
  write(dir, 'src/app.js', 'console.log("v1");\n');
  write(dir, 'README.md', '# demo\n');
  if (commit) {
    g(dir, 'add', '-A');
    g(dir, 'commit', '-q', '-m', 'initial');
  }
  return dir;
}

export function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

export function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

export function exists(dir, rel) {
  try {
    fs.lstatSync(path.join(dir, rel));
    return true;
  } catch {
    return false;
  }
}

/** Every git-visible thing the user owns: HEAD, branch, index bytes, status, branches, stash. */
export function userGitState(dir) {
  const gitDir = g(dir, 'rev-parse', '--absolute-git-dir').trim();
  let indexHash = null;
  try {
    indexHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(gitDir, 'index'))).digest('hex');
  } catch {
    /* no index */
  }
  const head = spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
  return {
    head,
    branch: g(dir, 'symbolic-ref', 'HEAD').trim(),
    branches: g(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/stash'),
    indexHash,
    staged: g(dir, 'diff', '--cached', '--name-status'),
    log: head ? g(dir, 'log', '--format=%H', 'HEAD') : '',
  };
}

/** Run the CLI as a child process. */
export function cli(args, { cwd, input, env } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    input: input ?? '',
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

export function fixture(name, replacements = {}) {
  let text = fs.readFileSync(path.join(FIXTURES, name), 'utf8');
  for (const [k, v] of Object.entries(replacements)) text = text.split(k).join(v);
  return text;
}

/** Recursively list files (relative paths) under dir, skipping .git. */
export function listFiles(dir, base = dir) {
  const outFiles = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) outFiles.push(...listFiles(abs, base));
    else outFiles.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return outFiles.sort();
}

/** Map of relative path -> content (or symlink target) for every file. */
export function tree(dir) {
  const m = {};
  for (const f of listFiles(dir)) {
    const abs = path.join(dir, f);
    const st = fs.lstatSync(abs);
    m[f] = st.isSymbolicLink() ? `-> ${fs.readlinkSync(abs)}` : fs.readFileSync(abs, 'utf8');
  }
  return m;
}
