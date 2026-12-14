// Runs in a worker thread (see backup.js): flushing the finished snapshot to
// disk takes seconds and would freeze the server on the main thread.
import Database from 'better-sqlite3';
import { workerData } from 'worker_threads';

try {
  const db = new Database(workerData.source, { readonly: true, fileMustExist: true });
  // Copy all pages in one go. Copying in steps would start over each time the
  // server writes to the database in between.
  await db.backup(workerData.dest, { progress: () => 0x7fffffff });
  db.close();
} catch (err) {
  // A SqliteError loses its message on the way to the main thread.
  throw new Error(err.message);
}
