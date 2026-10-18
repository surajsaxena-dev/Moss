/**
 * The folders that you opened last, for File › Open Recent. The list lives in
 * a small JSON file in the data folder of Moss.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_RECENT = 10;

/**
 * The list with a folder in front. A folder is in the list only once.
 * @param {readonly string[]} list
 * @param {string} folder
 */
export function addRecent(list, folder) {
  return [folder, ...list.filter((f) => f !== folder)].slice(0, MAX_RECENT);
}

/**
 * The list in the file, or an empty list.
 * @param {string} file
 * @returns {string[]}
 */
export function loadRecent(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(value)
      ? value.filter((f) => typeof f === 'string' && f.startsWith('/')).slice(0, MAX_RECENT)
      : [];
  } catch {
    return [];
  }
}

/**
 * Write the list. A temporary file and a rename keep the file whole.
 * @param {string} file
 * @param {readonly string[]} list
 */
export function saveRecent(file, list) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
