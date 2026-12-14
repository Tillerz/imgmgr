import { createHash } from 'crypto';
import { createReadStream, existsSync, statSync } from 'fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { Worker } from 'worker_threads';
import db from './db.js';
import { config, ROOT, isInsideImageRoot } from './config.js';

const NAME_RE = /^imgmgr-\d{4}-\d{2}-\d{2}\.db$/;
const FIRST_CHECK_MS = 60_000;      // let the startup scan finish first
const CHECK_INTERVAL_MS = 3_600_000;

function todayName() {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `imgmgr-${now.getFullYear()}-${m}-${d}.db`;
}

function snapshotTo(dest) {
  return new Promise((done, fail) => {
    const worker = new Worker(new URL('./backup-worker.js', import.meta.url), {
      workerData: { source: db.name, dest },
    });
    worker.on('error', fail);
    worker.on('exit', (code) => (code === 0 ? done() : fail(new Error(`backup worker exited with code ${code}`))));
  });
}

async function fileHash(path) {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest('hex');
}

// Cheap "was anything written?" marker, so an unchanged database is not
// snapshotted and compared again on every hourly check.
function dbStamp() {
  return [db.name, `${db.name}-wal`].map((p) => {
    const s = statSync(p, { throwIfNoEntry: false });
    return s ? `${s.mtimeMs}/${s.size}` : '-';
  }).join(' ');
}

async function listBackups(dir) {
  return (await readdir(dir)).filter(f => NAME_RE.test(f)).sort().reverse(); // newest first
}

let unchangedStamp = null;

// Copy the database (ratings, tags, captions, prompts) to config.backupDir, at
// most once per calendar day, keeping the newest config.backupKeep copies. A
// database identical to the newest backup is skipped, so quiet days don't push
// out older states.
//
// Returns the new file's path, or null if there was nothing to do.
export async function backupDatabase() {
  const dir = resolve(config.backupDir);
  if (isInsideImageRoot(dir)) throw new Error('backupDir must not be inside imageRoot');
  // An unmounted share leaves an empty mount point behind. Requiring the parent
  // keeps us from quietly "backing up" onto the local disk in that case.
  if (!existsSync(dirname(dir))) throw new Error(`${dirname(dir)} not found — is the drive mounted?`);
  await mkdir(dir, { recursive: true });

  const dest = join(dir, todayName());
  if (existsSync(dest)) return null;
  const stamp = dbStamp();
  if (stamp === unchangedStamp) return null;

  // SQLite writes the snapshot locally and only the finished file is copied:
  // its locking is unreliable on network shares. The rename at the end means a
  // dated file is always complete, even if the server is stopped midway.
  const snapshot = join(ROOT, config.cacheDir, 'backup.tmp');
  const partial = join(dir, 'imgmgr.partial');
  try {
    await rm(snapshot, { force: true });
    await snapshotTo(snapshot);
    const [newest] = await listBackups(dir);
    if (newest && await fileHash(snapshot) === await fileHash(join(dir, newest))) {
      unchangedStamp = stamp;
      return null;
    }
    await copyFile(snapshot, partial);
    if ((await stat(partial)).size !== (await stat(snapshot)).size) throw new Error('copy is incomplete');
    await rename(partial, dest);
  } finally {
    await rm(snapshot, { force: true });
  }

  for (const f of (await listBackups(dir)).slice(Math.max(1, config.backupKeep))) await rm(join(dir, f));
  return dest;
}

export function startBackups() {
  if (!config.backupDir) return;
  console.log(`[backup] daily database copy to ${config.backupDir}`);
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      const dest = await backupDatabase();
      if (dest) console.log(`[backup] database saved to ${dest}`);
    } catch (err) {
      console.warn(`[backup] failed: ${err.message}`);
    } finally {
      running = false;
    }
  };
  setTimeout(check, FIRST_CHECK_MS);
  setInterval(check, CHECK_INTERVAL_MS);
}
