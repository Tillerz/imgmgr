import { existsSync } from 'fs';
import { readdir, stat } from 'fs/promises';
import { join, dirname, basename } from 'path';
import { config } from './config.js';
import db from './db.js';
import { indexFile, upsertFolder } from './scanner.js';
import { broadcast } from './events.js';

const EXT_RE = new RegExp(`\\.(${config.supportedExtensions.join('|')})$`, 'i');
const POLL_INTERVAL = config.watchInterval ?? 5000;
const SETTLE_MS = 2000; // a file must stop growing for this long before indexing

const getIndexedAt = db.prepare('SELECT indexed_at FROM images WHERE path = ?');
const markPresent = db.prepare('UPDATE images SET missing_at = NULL WHERE path = ? AND missing_at IS NOT NULL');
const markMissing = db.prepare('UPDATE images SET missing_at = ? WHERE path = ? AND missing_at IS NULL');

// Today's dated folder. Switches one minute after midnight, so images finished
// right at the end of the day are still picked up.
function getTodayFolder() {
  const now = new Date(Date.now() - 60_000);
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return join(config.imageRoot, String(y), `${y}-${m}-${d}`);
}

// mtime + size, to tell whether a file changed. Null if the file is gone, '' if
// it can't be read for another reason (such as a share that just dropped out).
async function signature(filePath) {
  try {
    const s = await stat(filePath);
    return `${s.mtimeMs}/${s.size}`;
  } catch (err) { return err.code === 'ENOENT' ? null : ''; }
}

let folder = null;      // folder being watched
let seen = new Map();   // path -> signature, for files already handled

// List the folder on every poll instead of waiting for its mtime to change (as
// chokidar does): on the network share the client can keep serving an outdated
// folder mtime, and new images were never noticed.
async function poll() {
  const today = getTodayFolder();
  if (today !== folder) {
    folder = today;
    seen = new Map();
    console.log(`[watch] ${folder}${existsSync(folder) ? '' : ' (waiting for it)'} — poll ${POLL_INTERVAL / 1000}s`);
  }

  let names;
  // No folder yet, or the share dropped out. Either way nothing is known to be gone.
  try { names = await readdir(folder); } catch { return; }

  const current = new Map();
  for (const name of names) {
    if (!EXT_RE.test(name)) continue;
    const filePath = join(folder, name);
    const sig = await signature(filePath);
    if (sig !== null) current.set(filePath, sig); // the share can still list deleted files
  }

  let changed = false;

  const fresh = [...current].filter(([p, sig]) => sig && seen.get(p) !== sig);
  if (fresh.length) {
    await new Promise(r => setTimeout(r, SETTLE_MS));
    upsertFolder.run(folder, basename(folder), dirname(folder));
  }
  for (const [filePath, sig] of fresh) {
    if (await signature(filePath) !== sig) continue; // still being written — next poll
    const before = getIndexedAt.get(filePath)?.indexed_at;
    try {
      await indexFile(filePath);
    } catch (err) {
      console.warn(`[watch] index error: ${err.message}`);
      seen.set(filePath, sig); // don't retry until the file changes
      continue;
    }
    seen.set(filePath, sig);
    // indexFile skips unchanged files, so a file that came back needs this.
    const returned = markPresent.run(filePath).changes > 0;
    if (returned || getIndexedAt.get(filePath)?.indexed_at !== before) {
      changed = true;
      console.log(`[watch] +${filePath}`);
    }
  }

  // Flag only, never delete: ratings and tags must survive a vanished file.
  for (const filePath of [...seen.keys()]) {
    if (current.has(filePath)) continue;
    seen.delete(filePath);
    if (markMissing.run(Date.now(), filePath).changes) {
      changed = true;
      console.log(`[watch] -${filePath}`);
    }
  }

  if (changed) broadcast('images:changed');
}

export function startWatcher() {
  if (!existsSync(config.imageRoot)) {
    console.warn(`[watch] imageRoot not found: ${config.imageRoot}`);
    return;
  }
  const loop = async () => {
    try { await poll(); } catch (err) { console.warn('[watch] error:', err.message); }
    setTimeout(loop, POLL_INTERVAL); // only after the last poll is done, so they never overlap
  };
  loop();
}
