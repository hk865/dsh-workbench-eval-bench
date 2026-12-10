import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { BenchmarkManifest, BenchmarkTask } from '../src/types.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_BENCH_CACHE_DIR = '/home/hyh001/projects/agent-platform/.bench-cache';

export function resolveEvalsRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works both from src/scripts (ts) and dist/scripts (js)
  if (here.endsWith(`${join('dist', 'scripts')}`)) {
    return resolve(here, '..', '..');
  }
  return resolve(here, '..');
}

export function loadManifest(manifestPath = join(resolveEvalsRoot(), 'manifest.json')): BenchmarkManifest {
  const raw = readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw) as BenchmarkManifest;
}

async function runGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

export interface FetchRepoResult {
  taskId: string;
  targetDir: string;
  commitOid: string;
  sparse: boolean;
  reused: boolean;
}

export async function fetchPublicRepo(
  task: BenchmarkTask,
  cacheDir = DEFAULT_BENCH_CACHE_DIR,
): Promise<FetchRepoResult> {
  if (task.kind !== 'public_issue' || !task.repoUrl || !task.baseCommit) {
    throw new Error(`Task ${task.id} is not a fetchable public_issue task`);
  }

  mkdirSync(cacheDir, { recursive: true });
  const targetDir = join(cacheDir, task.id);
  const sparse = Array.isArray(task.sparsePaths) && task.sparsePaths.length > 0;

  if (existsSync(join(targetDir, '.git'))) {
    try {
      const head = await runGit(['rev-parse', 'HEAD'], targetDir);
      if (head === task.baseCommit) {
        return { taskId: task.id, targetDir, commitOid: head, sparse, reused: true };
      }
    } catch {
      // Re-clone cleanly below if existing directory is corrupted.
    }
    rmSync(targetDir, { recursive: true, force: true });
  }

  mkdirSync(targetDir, { recursive: true });
  try {
    await runGit(['init'], targetDir);
    await runGit(['remote', 'add', 'origin', task.repoUrl], targetDir);
    const fetchArgs = ['fetch', '--depth', '1'];
    if (sparse) {
      fetchArgs.push('--filter=blob:none');
    }
    fetchArgs.push('origin', task.baseCommit);
    await runGit(fetchArgs, targetDir);

    if (sparse && task.sparsePaths) {
      await runGit(['sparse-checkout', 'init', '--no-cone'], targetDir);
      await runGit(['sparse-checkout', 'set', ...task.sparsePaths], targetDir);
    }
    await runGit(['checkout', '--detach', 'FETCH_HEAD'], targetDir);
  } catch (err) {
    rmSync(targetDir, { recursive: true, force: true });
    // Fallback to shallow clone of default branch if server rejects direct SHA fetch
    const cloneArgs = ['clone', '--depth', '1'];
    if (sparse) {
      cloneArgs.push('--filter=blob:none', '--sparse');
    }
    cloneArgs.push(task.repoUrl, targetDir);
    try {
      await runGit(cloneArgs);
      if (sparse && task.sparsePaths) {
        await runGit(['sparse-checkout', 'set', '--no-cone', ...task.sparsePaths], targetDir);
      }
    } catch (fallbackErr) {
      const msg = err instanceof Error ? err.message : String(err);
      const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      throw new Error(`Failed to fetch ${task.id} (${task.repoUrl}): ${msg}; fallback: ${fbMsg}`);
    }
  }

  const commitOid = await runGit(['rev-parse', 'HEAD'], targetDir);
  return { taskId: task.id, targetDir, commitOid, sparse, reused: false };
}

function parseCliArgs(argv: string[]): { taskId?: string; all: boolean; cacheDir: string } {
  let taskId: string | undefined;
  let all = false;
  let cacheDir = DEFAULT_BENCH_CACHE_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--task' && argv[i + 1]) {
      taskId = argv[i + 1];
      i += 1;
    } else if (arg === '--all') {
      all = true;
    } else if (arg === '--cache-dir' && argv[i + 1]) {
      cacheDir = resolve(argv[i + 1]!);
      i += 1;
    }
  }
  return { taskId, all, cacheDir };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.all && !args.taskId) {
    console.error('Usage: fetch-repos --task <id> | --all [--cache-dir <dir>]');
    process.exitCode = 1;
    return;
  }

  const manifest = loadManifest();
  const candidates = manifest.tasks.filter((t) => {
    if (t.kind !== 'public_issue') return false;
    return args.all ? true : t.id === args.taskId;
  });

  if (candidates.length === 0) {
    console.error(`No matching public_issue task found for ${args.taskId ?? 'all'}`);
    process.exitCode = 1;
    return;
  }

  for (const task of candidates) {
    const res = await fetchPublicRepo(task, args.cacheDir);
    console.log(JSON.stringify(res));
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
