/**
 * Tracks the versions of the files something is built from.
 */

import { readFile, stat } from 'fs/promises';

type FileState = { version?: string; isFile: boolean; isDirectory: boolean };

/** The version of each path looked at, undefined for one that was not there. */
export type FileVersions = Map<string, string | undefined>;

// The inode tells apart two files behind a link: packages are often unpacked with one fixed date.
async function readFileState(path: string): Promise<FileState> {
  const stats = await stat(path).catch(() => undefined);
  if (!stats) return { isFile: false, isDirectory: false };
  return { version: `${stats.mtimeMs}-${stats.size}-${stats.ino}`, isFile: stats.isFile(), isDirectory: stats.isDirectory() };
}

// A page's modules are asked for together and share most of their packages: looks at one path
// that overlap share one read. It can only be older than a look of its own, so no change is missed.
const pendingStates = new Map<string, Promise<FileState>>();
function fileState(path: string): Promise<FileState> {
  let state = pendingStates.get(path);
  if (!state) {
    state = readFileState(path).finally(() => pendingStates.delete(path));
    pendingStates.set(path, state);
  }
  return state;
}

export async function areUpToDate(versions: FileVersions): Promise<boolean> {
  const comparisons = await Promise.all(Array.from(versions, async ([path, version]) => (await fileState(path)).version === version));
  return comparisons.every(Boolean);
}

/**
 * The files of one build. Each is looked at once, so all that is built from it agrees, and before
 * it is read, so a change meanwhile counts. One that is not there is tracked too: it may appear.
 */
export class TrackedFiles {
  readonly versions: FileVersions = new Map();
  readonly #states = new Map<string, Promise<FileState>>();
  readonly #contents = new Map<string, Promise<string | undefined>>();

  track(path: string): Promise<FileState> {
    let state = this.#states.get(path);
    if (!state) {
      state = fileState(path).then((current) => {
        this.versions.set(path, current.version);
        return current;
      });
      this.#states.set(path, state);
    }
    return state;
  }

  /** The content of a file, undefined when it is not there. */
  read(path: string): Promise<string | undefined> {
    let content = this.#contents.get(path);
    if (!content) {
      content = this.track(path).then(({ isFile }) => isFile ? readFile(path, 'utf-8') : undefined);
      this.#contents.set(path, content);
    }
    return content;
  }
}
