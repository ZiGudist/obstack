import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/**
 * A provider client installed under an npm alias, loaded under its real name.
 *
 * A package.json cannot name the same dependency twice, so a second version of a
 * client is installed as an alias (`openai487`), and that is not enough by
 * itself: require-in-the-middle derives the module name from the PATH
 * (`module-details-from-path` reads the segment after `node_modules/`), so
 * nothing under `node_modules/openai487/` is ever matched by a module definition
 * named `openai`. Measured — its prototypes come back unpatched.
 *
 * Copying the package once into `node_modules/.obstack-<alias>/node_modules/
 * <name>` restores the one thing the matcher reads, the directory name, and
 * nothing else: it is the tree npm already resolved, copied inside this package
 * so its own dependencies still resolve upward from the installed tree. Nothing
 * is downloaded, nothing is mutated, and the copy lands in `node_modules`, which
 * is not tracked. Callers assert the version, so a lockfile drift is loud rather
 * than silently testing one version twice.
 *
 * The copy is PUBLISHED BY RENAME rather than written into place. A `cpSync`
 * straight into `home` is not atomic: a Ctrl-C or a full disk mid-copy leaves a
 * half-copied tree that the reuse gate then accepts forever. A rename within one
 * filesystem is atomic, so nothing partial is ever published under that name.
 */
export function loadAlias<T>(alias: string, name: string): { exports: T; version: string } {
  const installed = path.dirname(require.resolve(alias));
  const wanted = versionIn(installed);
  const home = path.join(__dirname, "..", "..", "node_modules", `.obstack-${alias}`, "node_modules", name);
  if (versionIn(home) !== wanted) {
    // Per-pid, because `node:test` runs each test FILE in its own process and
    // two of them may reach this line at once.
    const staging = `${home}.tmp-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(path.dirname(home), { recursive: true });
    cpSync(installed, staging, { recursive: true });
    rmSync(home, { recursive: true, force: true });
    try {
      renameSync(staging, home);
    } catch (error) {
      // Renaming onto a non-empty directory fails: another process published
      // first. Its copy is as good as this one, so drop the staging tree and
      // use the winner — but only if there really is one.
      rmSync(staging, { recursive: true, force: true });
      if (versionIn(home) !== wanted) throw error;
    }
  }
  return { exports: require(home) as T, version: wanted ?? "" };
}

function versionIn(directory: string): string | undefined {
  const manifest = path.join(directory, "package.json");
  if (!existsSync(manifest)) return undefined;
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}
