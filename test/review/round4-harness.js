// Shared harness for the round-4 independent review tests (no tests in this file).
//
// Oracle used everywhere: after an undo/redo that broke, was killed, or ran
// while other programs saved files, and after the next command has cleaned
// up, every version of every file that ever existed must still be on disk or
// in some checkpoint: the state before the undo, the target state, and every
// save another program made while the undo ran.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { g } from '../helpers.js';
import { openRepo, listCheckpoints } from '../../src/repo.js';

export const blobSha = (buf, algo = 'sha1') =>
  crypto.createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest('hex');

/** rel -> 'f<sha>' / 'x<sha>' (exec) / 'l<sha of target>' for every file and symlink (.git excluded). */
export function disk(dir, { skip = () => false } = {}) {
  const m = new Map();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(r)) continue;
      const abs = path.join(dir, r);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(r);
      else if (st.isSymbolicLink()) m.set(r, `l${blobSha(fs.readlinkSync(abs, { encoding: 'buffer' }))}`);
      else m.set(r, `${st.mode & 0o100 ? 'x' : 'f'}${blobSha(fs.readFileSync(abs))}`);
    }
  };
  walk('');
  return m;
}

/** rel -> Set of blob ids on disk or in any checkpoint of this work tree. */
export function everyVersion(dir) {
  const all = new Map();
  const add = (rel, sha) => {
    if (!all.has(rel)) all.set(rel, new Set());
    all.get(rel).add(sha);
  };
  for (const [rel, v] of disk(dir)) add(rel, v.slice(1));
  for (const cp of listCheckpoints(openRepo(dir))) {
    for (const rec of g(dir, 'ls-tree', '-r', '-z', cp.tree).split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      add(rec.slice(tab + 1), rec.slice(0, tab).split(' ')[2]);
    }
  }
  return all;
}

/** Assert every (rel, 'f<sha>') in `maps` is on disk or in a checkpoint. */
export function assertNothingLost(assert, dir, maps, label) {
  const v = everyVersion(dir);
  for (const [what, m] of Object.entries(maps)) {
    for (const [rel, s] of m) {
      assert.ok(v.get(rel)?.has(s.slice(1)), `${label}: the ${what} version of ${rel} is lost`);
    }
  }
}

export const sameMap = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export function copyRepo(from, to) {
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  return to;
}

export const MUTATORS = [
  'renameSync', 'linkSync', 'symlinkSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'mkdirSync',
  'writeFileSync', 'copyFileSync', 'appendFileSync', 'chmodSync', 'openSync',
];

/**
 * Source of a preload-free child script that runs `<cmd>` (undo/redo/list) in
 * `dir` and, at mutating fs call number N counted from `startMarker`
 * (substring of a mkdir path, or '' = from the first call), runs `saves`
 * (another program saving files, atomic rename style) and then SIGKILLs
 * itself, at once or `killAfter` calls later (so the apply has time to move
 * the saved files aside before it dies).
 */
export function killScript(rootDir) {
  const href = (p) => JSON.stringify(new URL(`file://${p}`).href);
  return `import fs from 'node:fs';
import path from 'node:path';
import { cmdUndo, cmdRedo, cmdList } from ${href(path.join(rootDir, 'src', 'commands.js'))};
const [dir, n, cmd, startMarker, savesJson, killAfter = '0'] = process.argv.slice(2);
const saves = JSON.parse(savesJson);
const MUTATORS = ${JSON.stringify(MUTATORS)};
const orig = {};
let count = 0, started = startMarker === '';
for (const name of MUTATORS) {
  orig[name] = fs[name];
  fs[name] = function (...args) {
    if (name === 'openSync' && !/[wa+]/.test(String(args[1] ?? 'r'))) return orig[name].apply(this, args);
    if (!started && name === 'mkdirSync' && String(args[0]).includes(startMarker)) started = true;
    if (started) ++count;
    if (started && count === Number(n) + Number(killAfter) && Number(killAfter) > 0) process.kill(process.pid, 'SIGKILL');
    if (started && count === Number(n)) {
      for (const [rel, text] of saves) {
        const abs = path.join(dir, rel);
        try {
          orig.writeFileSync(abs + '.editor-tmp', text);
          orig.renameSync(abs + '.editor-tmp', abs);
        } catch { try { orig.rmSync(abs + '.editor-tmp', { force: true }); } catch {} }
      }
      if (Number(killAfter) === 0) process.kill(process.pid, 'SIGKILL');
    }
    return orig[name].apply(this, args);
  };
}
const quiet = () => true;
process.stdout.write = quiet; process.stderr.write = quiet;
const f = { undo: cmdUndo, redo: cmdRedo, list: cmdList }[cmd];
process.exitCode = await f({ cwd: dir, yes: true });
`;
}

/** Run a kill script; returns 'killed' or the exit status. */
export function runKill(script, dir, n, cmd, startMarker, saves = [], killAfter = 0) {
  const r = spawnSync(process.execPath, [script, dir, String(n), cmd, startMarker, JSON.stringify(saves), String(killAfter)], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return r.signal === 'SIGKILL' ? 'killed' : r.status;
}

/** Can this process mount a tmpfs (root on Linux, not in a locked-down container)? */
export function canMount(tmp) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) return false;
  const d = fs.mkdtempSync(path.join(tmp, 'mnt-probe-'));
  const r = spawnSync('mount', ['-t', 'tmpfs', '-o', 'size=1m', 'tmpfs', d]);
  if (r.status === 0) spawnSync('umount', [d]);
  fs.rmdirSync(d);
  return r.status === 0;
}

export function mount(...args) {
  const r = spawnSync('mount', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`mount ${args.join(' ')}: ${r.stderr}`);
}

export function umount(dir) {
  spawnSync('umount', [dir]);
  if (spawnSync('mountpoint', ['-q', dir]).status === 0) spawnSync('umount', ['-l', dir]);
}
