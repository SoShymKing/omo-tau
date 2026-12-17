import * as fs from "node:fs";
import * as path from "node:path";

export class SessionDeleteError extends Error {
  constructor(readonly status: 400 | 403 | 409, message: string) {
    super(message);
  }
}

// Only direct project entries can be selected from the history list. Do not
// follow a junction, directory symlink or file symlink on a destructive path.
export function prepareDeletion(root: string, file: string) {
  const invalid = () => new SessionDeleteError(403, "Choose a session from the session history");
  if (!path.isAbsolute(file) || path.extname(file) !== ".jsonl" || file.includes("\0")) throw invalid();
  const relative = path.relative(root, file);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.length !== 2 || parts[0] === ".." ||
      (process.platform === "win32" && relative.includes(":"))) throw invalid();

  const directory = path.join(fs.realpathSync(root), parts[0]);
  const target = path.join(directory, parts[1]);
  function inspect() {
    const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!parent) return;
    if (!parent.isDirectory() || path.relative(directory, fs.realpathSync(directory))) throw invalid();
    const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || path.relative(target, fs.realpathSync(target)))) throw invalid();
    return stat;
  }

  const original = inspect();
  return {
    target,
    unlink() {
      // Stopping a worker yields to other writers. Never remove its replacement.
      const current = inspect();
      if (!current) return;
      if (!original || original.dev !== current.dev || original.ino !== current.ino ||
          original.birthtimeNs !== current.birthtimeNs) {
        throw new SessionDeleteError(409, "Session changed. Refresh the list and try again.");
      }
      try { fs.unlinkSync(target); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    },
  };
}
