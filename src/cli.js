import path from 'node:path';
import { VERSION } from './version.js';
import { NotARepoError, openRepo } from './repo.js';
import { cmdList, cmdDiff, cmdUndo, cmdRedo, cmdRestore, cmdPrune } from './commands.js';
import { runHookCli, AGENTS } from './hook.js';
import { installHooks, detectAgents } from './init.js';
import { watch } from './watch.js';
import { out, err, c } from './ui.js';

const HELP = `scratch-that ${VERSION} - checkpoints of your working tree on every coding-agent turn, and undo.

Usage: npx scratch-that <command> [options]

  init [--agent claude,codex,gemini|all] [--global] [--remove] [--dry-run]
                      install agent hooks (default: agents found in your home dir)
  list [--all] [--limit N]
                      turns, newest first: when, files changed, the prompt
  undo [n]            restore the files to how they were before turn #n from
                      \`list\` (default: one turn further back than now;
                      repeat to keep stepping back)
  redo                reverse the last undo
  diff [n] [--stat]   what turn n changed (default 1 = last turn)
  restore <id>        restore any checkpoint id from \`list --all\`
  prune [--keep N]    delete checkpoints older than the newest N turns (default 50)
  watch [--interval ms] [--quiet ms]
                      no hooks needed: checkpoint on each burst of file changes
  hook <agent>        (used by agent hooks) read the hook JSON on stdin, checkpoint

Options:
  -y, --yes           apply without asking (undo, redo, restore, prune)
  --dry-run           show what would change, change nothing
  --force             let undo/redo/restore replace a folder that holds ignored
                      files, or files git stored differently from the bytes on
                      disk (they are saved in a checkpoint first)
  -C <dir>            run as if started in <dir>
  -h, --help          this help
  -v, --version       print the version
`;

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const takeValue = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    if (a === '-y' || a === '--yes') flags.yes = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--global') flags.global = true;
    else if (a === '--remove') flags.remove = true;
    else if (a === '--stat') flags.stat = true;
    else if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '-v' || a === '--version') flags.version = true;
    else if (a === '-C' || a === '--cwd') flags.cwd = takeValue();
    else if (a === '--agent') flags.agent = takeValue();
    else if (a === '--keep') flags.keep = posInt(takeValue(), a);
    else if (a === '--limit') flags.limit = posInt(takeValue(), a);
    else if (a === '--interval') flags.interval = posInt(takeValue(), a);
    else if (a === '--quiet') flags.quiet = posInt(takeValue(), a);
    else if (a === '--command') flags.command = takeValue();
    else if (a.startsWith('--') && a.includes('=')) {
      const [k, v] = a.split(/=(.*)/s);
      return parseArgs([...argv.slice(0, i), k, v, ...argv.slice(i + 1)]);
    } else if (a.startsWith('-') && a !== '-') throw new UsageError(`Unknown option ${a}`);
    else pos.push(a);
  }
  return { flags, pos };
}

class UsageError extends Error {}

function posInt(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${name} must be a whole number of 1 or more (got "${v}")`);
  return n;
}

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      err(e.message);
      err('Run `npx scratch-that --help` for usage.');
      return 2;
    }
    throw e;
  }
  const { flags, pos } = parsed;
  const [cmd, ...rest] = pos;
  if (flags.version) {
    out(VERSION);
    return 0;
  }
  if (flags.help || !cmd || cmd === 'help') {
    out(HELP);
    return 0;
  }
  const cwd = path.resolve(flags.cwd || process.cwd());
  const common = { cwd, yes: !!flags.yes, dryRun: !!flags.dryRun, force: !!flags.force };

  try {
    switch (cmd) {
      case 'hook':
        return await runHookCli(rest[0] || 'claude');
      case 'list':
      case 'ls':
        return cmdList({ cwd, all: !!flags.all, limit: flags.limit || 20 });
      case 'undo':
        return await cmdUndo({ ...common, n: rest[0] ? posInt(rest[0], 'undo <n>') : undefined });
      case 'redo':
        return await cmdRedo(common);
      case 'diff':
        return cmdDiff({ cwd, n: rest[0] ? posInt(rest[0], 'diff <n>') : 1, stat: !!flags.stat });
      case 'restore':
        if (!rest[0]) throw new UsageError('restore needs a checkpoint id (see `list --all`)');
        return await cmdRestore({ ...common, id: posInt(rest[0], 'restore <id>') });
      case 'prune':
        return await cmdPrune({ ...common, keep: flags.keep || 50 });
      case 'init':
        return runInit(cwd, flags);
      case 'watch':
        return await runWatch(cwd, flags);
      default:
        throw new UsageError(`Unknown command "${cmd}"`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      err(e.message);
      err('Run `npx scratch-that --help` for usage.');
      return 2;
    }
    if (e instanceof NotARepoError) {
      err(e.message);
      return 1;
    }
    err(`scratch-that: ${e.message}`);
    if (process.env.SCRATCH_THAT_DEBUG) err(e.stack);
    return 1;
  }
}

function runInit(cwd, flags) {
  let agents;
  if (!flags.agent) {
    const found = detectAgents();
    agents = found.agents;
    if (found.defaulted) {
      out(c.yellow('No ~/.claude, ~/.codex or ~/.gemini folder found, so setting up Claude Code. Use --agent to choose.'));
    }
  }
  else if (flags.agent === 'all') agents = [...AGENTS];
  else agents = flags.agent.split(',').map((s) => s.trim()).filter(Boolean);
  const results = installHooks({
    cwd,
    agents,
    global: !!flags.global,
    remove: !!flags.remove,
    dryRun: !!flags.dryRun,
    command: flags.command,
  });
  let failed = false;
  for (const r of results) {
    const where = path.relative(cwd, r.file).startsWith('..') ? r.file : path.relative(cwd, r.file);
    if (r.status === 'error') {
      failed = true;
      err(`${c.red('x')} ${r.label}: ${where}: ${r.message}`);
      continue;
    }
    const verb = {
      installed: flags.dryRun ? 'would add hooks to' : 'added hooks to',
      removed: flags.dryRun ? 'would remove hooks from' : 'removed hooks from',
      unchanged: 'already set up in',
      absent: 'no scratch-that hooks in',
    }[r.status];
    out(`${c.green('✓')} ${r.label}: ${verb} ${where}`);
    if (r.backup) out(c.dim(`  backup: ${r.backup}`));
    if (r.deletedFile) out(c.dim('  the file was left empty, so it was deleted'));
    if (r.excluded) out(c.dim('  added .claude/settings.local.json to .git/info/exclude so it stays out of commits'));
    if (r.status === 'installed' && r.command) out(c.dim(`  runs: ${r.command}`));
    if (r.note) out(c.yellow(`  ${r.note}`));
  }
  if (!flags.remove && !failed && !flags.dryRun) {
    out(`\nNow use your agent as usual. Each prompt saves a checkpoint first.`);
    out(`Then: ${c.cyan('npx scratch-that list')}, ${c.cyan('npx scratch-that undo')}`);
  }
  return failed ? 1 : 0;
}

async function runWatch(cwd, flags) {
  const repo = openRepo(cwd);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let turns = 0;
  await watch(repo, {
    interval: flags.interval || 1000,
    quiet: flags.quiet || 2000,
    signal: controller.signal,
    onEvent(ev) {
      const t = new Date().toLocaleTimeString();
      if (ev.type === 'ready') out(`Watching ${repo.top} (Ctrl-C to stop). A checkpoint is saved when files start changing.`);
      if (ev.type === 'turn-start') out(`${c.dim(t)} changes started: saved the state before them (checkpoint ${ev.checkpoint.seq})`);
      if (ev.type === 'turn-end') {
        turns++;
        out(`${c.dim(t)} changes settled (checkpoint ${ev.checkpoint.seq})`);
      }
      if (ev.type === 'error') err(`${c.dim(t)} snapshot failed: ${ev.error.message}`);
    },
  });
  out(`\nStopped. Recorded ${turns} turn(s). See them with: npx scratch-that list`);
  return 0;
}
