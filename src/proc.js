import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

/**
 * Start time of a process, to tell a reused PID from the original holder.
 * Linux: field 22 of /proc/<pid>/stat (clock ticks since boot).
 * Elsewhere (macOS, BSD): `ps -o lstart=` (the start date as text).
 * null when it can't be read.
 */
export function procStart(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') return null;
  try {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    const s = r.status === 0 ? r.stdout.trim() : '';
    return s || null;
  } catch {
    return null;
  }
}

/**
 * Is the process that recorded (pid, start) still running? A PID that exists
 * but started at a different time has been reused by another program.
 */
export function stillRunning(pid, start) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return false;
  }
  const now = procStart(pid);
  if (now && start && now !== start) return false;
  return true;
}
