import type { CoreDb } from '../db.js';

export function countHostDesiredObjects(coreDb: CoreDb) {
  return coreDb.sqlite.prepare('SELECT count(*) FROM host_desired_objects').pluck().get();
}
