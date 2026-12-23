/**
 * Where bgrun runs ps, lsof and other helpers. Linux starts no program from a folder the account
 * cannot enter, so a helper must never inherit the caller's folder.
 */
export const SYSTEM_FOLDER = process.platform === 'win32' ? undefined : '/';
