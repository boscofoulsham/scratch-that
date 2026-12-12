// Renames that only change case (Readme.md -> README.md, Docs/ -> docs/) on a
// case-insensitive disk, as on macOS and Windows by default. Git (with
// core.ignorecase) keeps the old name for such a file, so snapshots used to
// record the old case: undo then left the new names in place, and with
// core.ignorecase=false (both names recorded) undo deleted the renamed files.
//
// Runs on a case-insensitive temp folder: natively on macOS, and on Linux on
// a ciopfs FUSE mount (case-insensitive, case-preserving) when ciopfs, FUSE
// and root are there (set SCRATCH_THAT_CIOPFS to its path if it isn't on
// PATH). ciopfs drops the case of a name made by link(), so on that mount
// hard links are turned off here and scratch-that copies instead, as it does
// on any file system without hard links.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cmdUndo, cmdRedo } from '../src/commands.js';
import { openRepo, listCheckpoints } from '../src/repo.js';
import { caseInsensitive, nameOnDisk } from '../src/names.js';
import { turn, quiet } from './review/_util.js';

function findCiopfs() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || !fs.existsSync('/dev/fuse')) return null;
  const which = spawnSync('sh', ['-c', 'command -v ciopfs'], { encoding: 'utf8' }).stdout.trim();
  return process.env.SCRATCH_THAT_CIOPFS || which || null;
}

let base = null; // a case-insensitive folder for the repos
let mounted = null;
let noLinks = false;
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-that-case-')));
after(() => {
  if (mounted) spawnSync('fusermount', ['-u', mounted]);
  fs.rmSync(work, { recursive: true, force: true });
});
{
  const native = path.join(work, 'native');
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native, 'Probe'), '');
  if (fs.existsSync(path.join(native, 'PROBE'))) base = native;
  else if (findCiopfs()) {
    const back = path.join(work, 'back');
    const mnt = path.join(work, 'mnt');
    fs.mkdirSync(back);
    fs.mkdirSync(mnt);
    // No kernel caching of names: ciopfs answers every lookup itself.
    const r = spawnSync(findCiopfs(), [back, mnt, '-o', 'use_ino,entry_timeout=0,attr_timeout=0,negative_timeout=0'], { encoding: 'utf8' });
    if (r.status === 0) {
      mounted = mnt;
      base = mnt;
      noLinks = true;
    }
  }
}
const T = { timeout: 600000, skip: base ? false : 'needs a case-insensitive disk (macOS, or ciopfs + FUSE + root on Linux)' };

function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

let n = 0;
function repo(ignorecase) {
  const dir = path.join(base, `r${++n}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  if (ignorecase !== undefined) git(dir, 'config', 'core.ignorecase', ignorecase);
  return dir;
}

function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

/** Every file under `dir` (not .git) by the name readdir gives: Map name -> content. */
function disk(dir) {
  const m = new Map();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else m.set(r, fs.readFileSync(path.join(dir, r), 'utf8'));
    }
  };
  walk('');
  return m;
}
const show = (m) => JSON.stringify([...m].sort());

async function run(fn) {
  const ln = fs.linkSync;
  if (noLinks) {
    fs.linkSync = () => {
      throw Object.assign(new Error('EPERM: no hard links here'), { code: 'EPERM' });
    };
  }
  try {
    return await quiet(fn);
  } finally {
    fs.linkSync = ln;
  }
}

test('the temp folder used here really is case-insensitive, and scratch-that sees that', T, () => {
  const dir = repo();
  assert.equal(caseInsensitive(dir), true);
  write(dir, 'Readme.md', 'x\n');
  assert.equal(nameOnDisk(dir, 'README.md'), 'Readme.md');
  assert.equal(nameOnDisk(dir, 'Readme.md'), 'Readme.md');
  assert.equal(nameOnDisk(dir, 'nothing.md'), null);
});

test('case-sensitive disks are left to the old code path', () => {
  const dir = fs.mkdtempSync(path.join(work, 'cs-'));
  fs.writeFileSync(path.join(dir, 'Probe'), '');
  assert.equal(caseInsensitive(dir), fs.existsSync(path.join(dir, 'PROBE')));
});

for (const ignorecase of [undefined, 'true', 'false']) {
  const cfg = ignorecase === undefined ? 'core.ignorecase as git init set it' : `core.ignorecase=${ignorecase}`;

  test(`case-only renames of a file, an edited file and a folder (${cfg}): undo and redo put back the exact names and bytes`, T, async () => {
    const dir = repo(ignorecase);
    write(dir, 'Readme.md', 'readme\n');
    write(dir, 'notes.md', 'notes\n');
    write(dir, 'Docs/guide.md', 'guide\n');
    write(dir, 'Docs/api/ref.md', 'ref\n');
    write(dir, 'src/app.js', 'app\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    const before = disk(dir);
    turn(dir, 'rename by case', () => {
      fs.renameSync(path.join(dir, 'Readme.md'), path.join(dir, 'README.md'));
      fs.renameSync(path.join(dir, 'notes.md'), path.join(dir, 'Notes.md'));
      fs.appendFileSync(path.join(dir, 'Notes.md'), 'agent line\n');
      // Through another name: some file systems refuse a folder rename by case alone.
      fs.renameSync(path.join(dir, 'Docs'), path.join(dir, 'Docs.tmp'));
      fs.renameSync(path.join(dir, 'Docs.tmp'), path.join(dir, 'docs'));
      write(dir, 'src/app.js', 'app by agent\n');
    });
    const after = disk(dir);
    assert.deepEqual([...after.keys()].sort(), ['Notes.md', 'README.md', 'docs/api/ref.md', 'docs/guide.md', 'src/app.js']);
    // The turn's checkpoint has the names as they were on disk.
    const cps = listCheckpoints(openRepo(dir));
    const names = git(dir, 'ls-tree', '-r', '--name-only', cps.at(-1).tree).trim().split('\n').sort();
    assert.deepEqual(names, ['Notes.md', 'README.md', 'docs/api/ref.md', 'docs/guide.md', 'src/app.js']);

    const u = await run(() => cmdUndo({ cwd: dir, yes: true }));
    assert.equal(u.code, 0, u.output);
    assert.equal(show(disk(dir)), show(before), `undo not exact\n${u.output}`);
    assert.doesNotMatch(u.output, /could not be restored exactly|left as they are/, u.output);
    const r = await run(() => cmdRedo({ cwd: dir, yes: true }));
    assert.equal(r.code, 0, r.output);
    assert.equal(show(disk(dir)), show(after), `redo not exact\n${r.output}`);
    assert.doesNotMatch(r.output, /could not be restored exactly|left as they are/, r.output);
  });

  test(`a case-only rename, then the user edits the file before undo (${cfg}): the edit is saved, nothing is lost`, T, async () => {
    const dir = repo(ignorecase);
    write(dir, 'Readme.md', 'readme\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    turn(dir, 'rename by case', () => fs.renameSync(path.join(dir, 'Readme.md'), path.join(dir, 'README.md')));
    write(dir, 'README.md', 'USER EDIT\n');
    const u = await run(() => cmdUndo({ cwd: dir, yes: true }));
    assert.equal(u.code, 0, u.output);
    assert.equal(show(disk(dir)), show(new Map([['Readme.md', 'readme\n']])), u.output);
    const r = await run(() => cmdRedo({ cwd: dir, yes: true }));
    assert.equal(r.code, 0, r.output);
    assert.equal(show(disk(dir)), show(new Map([['README.md', 'USER EDIT\n']])), r.output);
  });
}
