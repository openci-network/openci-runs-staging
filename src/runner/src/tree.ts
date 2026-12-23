import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface TreeFile {
  path: string;
  executable: boolean;
}

/** UTF-8 text of a listed file, or null when it is larger than `maxBytes`. */
export function readTreeText(root: string, path: string, maxBytes: number): string | null {
  const file = join(root, path);
  return statSync(file).size > maxBytes ? null : readFileSync(file, "utf8");
}

export function listTree(root: string, dir = ""): TreeFile[] {
  const files: TreeFile[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    // Archive extraction drops links that leave the tree, so an in-tree link to a regular file is listed
    // under its own path (a symlinked .openci.yml, go.mod or package.json must match its exact name).
    // Directory and dangling links stay out so listing cannot loop or duplicate the target tree.
    if (entry.isSymbolicLink()) {
      try {
        const target = statSync(join(root, path), { throwIfNoEntry: false });
        if (target?.isFile()) files.push({ path, executable: (target.mode & 0o111) !== 0 });
      } catch {
        // Dangling or looping links are not regular files.
      }
      continue;
    }
    if (entry.isDirectory()) files.push(...listTree(root, path));
    else files.push({ path, executable: (statSync(join(root, path)).mode & 0o111) !== 0 });
  }
  return files;
}
