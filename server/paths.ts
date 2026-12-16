import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function nearestExisting(target: string): string {
  let cur = path.resolve(target);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    return fs.realpathSync(cur);
  } catch {
    return cur;
  }
}

/**
 * Refuse config, password, cert, and key paths that live in this repository
 * (including via a symlink whose target is inside the repo).
 */
export function assertOutsideRepo(target: string, label: string): string {
  const resolved = path.resolve(target);
  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    const ancestor = nearestExisting(resolved);
    const rest = path.relative(ancestor, resolved);
    real = rest ? path.join(ancestor, rest) : ancestor;
    try {
      const ancestorReal = fs.realpathSync(nearestExisting(resolved));
      real = rest ? path.join(ancestorReal, rest) : ancestorReal;
    } catch {
      // Fall through with the resolved path.
    }
  }
  if (isInside(repoRoot, resolved) || isInside(repoRoot, real)) {
    throw new Error(
      `Refusing to use ${label} inside the repository (${resolved}). ` +
        "Put it in ~/.config/terminal-notes or pass a path outside the repo.",
    );
  }
  return resolved;
}
