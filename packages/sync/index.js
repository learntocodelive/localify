/**
 * @localify/sync
 * Public entry point for offline replica storage, sync engine, conflict resolution & search.
 */
export {
  SYNC_DB_NAME,
  SYNC_DB_VERSION,
  STORE_NAMES,
  createIndexedDbSyncStore,
  createMemorySyncStore,
} from './store.js';

export {
  SYNC_STATES,
  computeFractionalSortKey,
  createSyncEngine,
} from './engine.js';
