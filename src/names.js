// File names on case-insensitive disks (macOS and Windows by default).
// There `notes.md` and `Notes.md` are one file, and lstat() finds it by
// either name; only readdir() tells which name it really has. Git, with
// core.ignorecase, keeps the name it first saw for a file, so a rename that
// only changes case (Readme.md -> README.md) is invisible to `git add`.
import fs from 'node:fs';
import path from 'node:path';

const lstat = (abs) => fs.lstatSync(abs, { throwIfNoEntry: false }) || null;
const swapCase = (s) => [...s].map((ch) => (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase())).join('');
const nfc = (s) => s.normalize('NFC');

const probed = new Map();

/**
 * Is the folder `top` on a case-insensitive file system? Checked once per
 * folder, by looking up an existing name (.git, normally) with its case swapped.
 */
export function caseInsensitive(top) {
  if (probed.has(top)) return probed.get(top);
  let result = false;
  try {
    const names = fs.readdirSync(top);
    const probe = names.includes('.git') ? '.git' : names.find((n) => swapCase(n) !== n);
    if (probe) {
      const other = swapCase(probe);
      const a = lstat(path.join(top, probe));
      const b = !names.includes(other) && lstat(path.join(top, other));
      result = Boolean(a && b && a.ino === b.ino && a.dev === b.dev);
    }
  } catch {
    /* unreadable: treat as case-sensitive (the old behaviour) */
  }
  probed.set(top, result);
  return result;
}

/**
 * The path `rel` (inside `top`) really has on disk, which on a
 * case-insensitive disk can differ in case from `rel`. Returns `rel` itself
 * when the names match (also when they differ only in Unicode form), and
 * null when nothing is there. `listing` (a Map) caches folder listings
 * across calls.
 */
export function nameOnDisk(top, rel, listing = new Map()) {
  const parts = rel.split('/');
  const out = [];
  for (const part of parts) {
    const dir = path.join(top, ...out);
    if (!listing.has(dir)) {
      try {
        listing.set(dir, fs.readdirSync(dir));
      } catch {
        listing.set(dir, null);
      }
    }
    const names = listing.get(dir);
    if (!names) return null;
    if (names.includes(part) || names.some((n) => nfc(n) === nfc(part))) {
      out.push(part);
      continue;
    }
    const st = lstat(path.join(dir, part));
    if (!st) return null;
    const hit =
      names.find((n) => n.toLowerCase() === part.toLowerCase() && lstat(path.join(dir, n))?.ino === st.ino) ||
      names.find((n) => lstat(path.join(dir, n))?.ino === st.ino);
    if (!hit) return null;
    out.push(hit);
  }
  return out.join('/');
}

/**
 * Of the paths in a git index, those that are on disk under another case
 * (one of their folders, or the file itself, was renamed by case only).
 * Removing them from the index lets `git add --all` add them again under the
 * name they have now.
 */
export function renamedByCase(top, paths) {
  const listing = new Map();
  const namesIn = (dir) => {
    if (!listing.has(dir)) {
      let set = null;
      try {
        set = new Set(fs.readdirSync(path.join(top, dir)).map(nfc));
      } catch {
        /* gone, or not a folder: git add sees that itself */
      }
      listing.set(dir, set);
    }
    return listing.get(dir);
  };
  const out = [];
  for (const p of paths) {
    let dir = '';
    for (const part of p.split('/')) {
      const set = namesIn(dir);
      if (!set) break;
      if (!set.has(nfc(part))) {
        if (lstat(path.join(top, dir, part))) out.push(p); // there, under another case
        break;
      }
      dir = dir ? `${dir}/${part}` : part;
    }
  }
  return out;
}
