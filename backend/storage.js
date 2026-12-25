'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * Create an atomic JSON file store with serialized writes.
 *
 * Why serialize + write-then-rename?
 * During fast polling (e.g. 100 ms intervals), multiple ticks can schedule saves
 * back-to-back. Serializing writes through a promise queue and renaming a temp
 * file guarantees readers never observe a half-written JSON file.
 *
 * @param {string} filePath Absolute path to the JSON persistence file.
 */
function createJsonStore(filePath) {
  let writeChain = Promise.resolve();

  async function load(fallbackState) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallbackState;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return fallbackState;
      }
      console.warn(`[storage] Failed to read ${filePath}, using defaults:`, error.message);
      return fallbackState;
    }
  }

  function save(snapshot) {
    const payload = JSON.stringify(snapshot, null, 2);
    writeChain = writeChain
      .then(async () => {
        const dir = path.dirname(filePath);
        await fs.mkdir(dir, { recursive: true });
        const tempPath = `${filePath}.${process.pid}.tmp`;
        await fs.writeFile(tempPath, payload, 'utf8');
        await fs.rename(tempPath, filePath);
      })
      .catch((error) => {
        console.error(`[storage] Failed to persist state to ${filePath}:`, error.message);
      });

    return writeChain;
  }

  function flush() {
    return writeChain;
  }

  return { load, save, flush };
}

module.exports = { createJsonStore };
