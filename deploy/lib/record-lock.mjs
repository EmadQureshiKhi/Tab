// One writer per record file.
//
// A run reads its record once and writes the whole file back after every
// step, so two runs on the same file (two batches at once) each overwrite the
// other's steps. A run therefore holds `<record>.lock`, naming its process,
// for as long as it runs; a second run refuses while that process is alive,
// and takes over a lock whose process has gone.

import { readFileSync, rmSync, writeFileSync } from "node:fs";

/** Whether a process with this id is running (signal 0 only checks). */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Takes the lock on `recordFile` for this process, or throws naming the run
 * that holds it. Returns the function that releases it; it is also released
 * when the process exits.
 */
export function lockRecord(recordFile, pid = process.pid) {
  const file = `${recordFile}.lock`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, `${pid}\n`, { flag: "wx" });
      const release = () => {
        try {
          if (readFileSync(file, "utf8").trim() === String(pid)) rmSync(file);
        } catch {
          // Already gone.
        }
      };
      process.once("exit", release);
      return release;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = Number.parseInt(readFileSync(file, "utf8"), 10);
      if (Number.isInteger(holder) && holder !== pid && alive(holder)) {
        throw new Error(`another run (process ${holder}) is writing ${recordFile}; wait for it to end, then run again`);
      }
      // The process that held it has gone (or it is this one): take it over.
      rmSync(file, { force: true });
    }
  }
  throw new Error(`could not lock ${recordFile}`);
}
