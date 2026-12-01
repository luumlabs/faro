/**
 * The exit code of a Faro server that found faro.db written by a newer Faro than itself (server/src/db.ts NewerDatabase):
 * it did not open the data (nothing was changed) and does not start again by itself. The Mac app (desktop/src/server.ts)
 * reads it to say so instead of trying again; EX_CONFIG of sysexits.h.
 */
export const NEWER_DATA_EXIT = 78
