import { existsSync, readFileSync, realpathSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { types } from "node:util";
import type { InstrumentationBase } from "@opentelemetry/instrumentation";
import { swallowed } from "./fail-open";

/**
 * The model clients in an application made of ES modules.
 *
 * `openai` and `@anthropic-ai/sdk` ship each file twice, `x.js` for `require()`
 * and `x.mjs` for `import`, and each has classes of its own. OpenTelemetry's
 * require hook reaches the first ones only, so a client that was imported ran
 * unpatched. There is an import hook as well, but it has to be registered before
 * the application starts, with a flag on the command line.
 *
 * It takes no hook, because what obstack patches is a method on a class and not an
 * export: the class can be patched at any time, also when the application holds it
 * already or has made a client from it. All it takes is the same copy of the module
 * that `import` gives, and `require()` of an ES module is that copy. So `init()`
 * may stand below the imports, which is where it runs wherever it is written.
 */

/** A file of a client, as OpenTelemetry's require hook would patch it. */
interface ClientFile {
  /** The package: `openai`. */
  readonly client: string;
  /** The file in it, as `import` names it: `openai/resources/….mjs`. */
  readonly specifier: string;
  readonly versions: readonly string[];
  patch(moduleExports: unknown): unknown;
}

function clientFiles(instrumentations: readonly InstrumentationBase[]): ClientFile[] {
  return instrumentations
    .flatMap((instrumentation) => instrumentation.getModuleDefinitions())
    .flatMap(({ name: client, files }) =>
      files.map((file) => ({
        client,
        specifier: file.name.split(path.sep).join("/").replace(/\.js$/, ".mjs"),
        versions: file.supportedVersions,
        patch: (moduleExports: unknown) => file.patch(moduleExports),
      })),
    );
}

/**
 * Whether an ES module brought obstack in. Node says so: the `parent` of a module
 * is the one that required it, and undefined if none did. The entry point can have
 * no parent either, without being an ES module.
 */
export function isImported(): boolean {
  let first: NodeModule = module;
  while (first.parent) first = first.parent;
  return first.parent === undefined && first !== require.main;
}

/** Patches the clients an application of ES modules uses, loaded already or not. */
export function patchImported(instrumentations: readonly InstrumentationBase[]): void {
  for (const file of clientFiles(instrumentations)) {
    // A CommonJS library may have required its copy while the imports ran.
    for (const { exports } of requiredBefore(file)) patch(file, exports);

    for (const found of installed(file.specifier)) {
      const root = rootOf(found, file);
      if (!isSupported(file, root) || choosesFetchLater(root)) continue;
      const loaded = esModule(found);
      if (loaded) patch(file, loaded);
      // A runtime that cannot say now can say soon: Node before 20.19 and 22.12, or
      // a client that is being imported at this moment.
      else {
        import(/* webpackIgnore: true */ pathToFileURL(found).href).then(
          (exports: unknown) => patch(file, exports),
          (error: unknown) => swallowed(`importing ${file.specifier}`, error),
        );
      }
    }
  }
}

/** The classes with a call to record that a client is made of, whichever copy they
 *  came from: the prototype of each, and the end of the name of its file. */
export function classesOf(client: unknown): Map<object, string> {
  const classes = new Map<object, string>();
  try {
    const { chat, responses, messages, beta } = (client ?? {}) as Record<string, Record<string, unknown> | undefined>;
    const resources = {
      "resources/chat/completions/completions.mjs": chat?.completions,
      "resources/responses/responses.mjs": responses,
      "resources/messages/messages.mjs": messages,
      "resources/beta/messages/messages.mjs": beta?.messages,
    };
    for (const [file, resource] of Object.entries(resources)) {
      // The class that has the method, so that a subclass does not get a patch of its own on top.
      let prototype = resource ? Object.getPrototypeOf(resource) : null;
      while (prototype && !Object.hasOwn(prototype, "create")) prototype = Object.getPrototypeOf(prototype);
      if (prototype) classes.set(prototype, file);
    }
  } catch (error) {
    swallowed("wrapping a client", error);
  }
  return classes;
}

export function patchClasses(instrumentations: readonly InstrumentationBase[], classes: Map<object, string>): void {
  for (const [prototype, name] of classes) {
    const file = clientFiles(instrumentations).find((each) => each.specifier.endsWith(name));
    // Each file exports one of the three, and its patch looks for no other.
    if (file) patch(file, { Completions: { prototype }, Responses: { prototype }, Messages: { prototype } });
  }
}

/**
 * In CommonJS the require hook sees what is loaded after `init()` and nothing
 * before it. The application still works, so this is the only sign there is.
 */
export function warnAboutRequired(instrumentations: readonly InstrumentationBase[]): void {
  const missed = clientFiles(instrumentations).filter((file) => requiredBefore(file).length > 0);
  if (missed.length === 0) return;
  const names = [...new Set(missed.map((file) => file.client))].join(" and ");
  console.warn(
    `obstack: calls to ${names} are not recorded unless you pass the client to wrap(), because init() ran after the import. To record them all, call init() in a file of its own, and import that file first.`,
  );
}

function patch(file: ClientFile, moduleExports: unknown): void {
  try {
    file.patch(moduleExports);
  } catch (error) {
    swallowed(`patching ${file.specifier}`, error);
  }
}

/** The CommonJS copies of a file that are loaded. */
function requiredBefore(file: ClientFile): NodeModule[] {
  const tail = path.join(path.sep, "node_modules", file.specifier.replace(/\.mjs$/, ".js"));
  return Object.values(require.cache ?? {}).filter(
    (module): module is NodeModule =>
      !!module?.filename?.endsWith(tail) && isSupported(file, rootOf(module.filename, file)),
  );
}

/** A place in the working directory, if that lies in the folder whose `node_modules` holds this file. */
function workingDirectoryOf(file: string): string | undefined {
  const { sep } = path;
  const [project] = file.split(`${sep}node_modules${sep}`);
  if (!project || project === file) return undefined;
  const here = realpathSync(process.cwd());
  return `${here}${sep}`.startsWith(`${realpathSync(project)}${sep}`) ? path.join(here, "index.js") : undefined;
}

/**
 * Where `import` would find a file: from obstack, from the entry point, and from the working
 * directory if that is a folder of the project obstack is installed in, as in a monorepo. Not from
 * another one: what is found is run, and a program can be started in a folder somebody else filled.
 * A bundle can give this file a name that leads nowhere, so the project of the entry point counts too.
 */
function installed(specifier: string): Set<string> {
  const found = new Set<string>();
  const { 1: entry = "" } = process.argv;
  for (const start of [() => __filename, () => entry, () => workingDirectoryOf(__filename), () => workingDirectoryOf(entry)]) {
    try {
      const from = start();
      if (from) found.add(Module.createRequire(from).resolve(specifier));
    } catch {
      // Not installed there, which is the normal case for a client nobody uses.
    }
  }
  return found;
}

/** Whether the application has this version of a client installed, and obstack records it. */
export function hasInstalled(instrumentations: readonly InstrumentationBase[], client: string, version: string): boolean {
  return clientFiles(instrumentations)
    .filter((file) => file.client === client)
    .some((file) =>
      [...installed(file.specifier)].some((found) => {
        const root = rootOf(found, file);
        return versionIn(root) === version && isSupported(file, root);
      }),
    );
}

/** The directory of the package, from where one of its files was found, `.js` or `.mjs`. */
function rootOf(found: string, { client, specifier }: ClientFile): string {
  const inside = path.dirname(specifier.slice(client.length + 1)).split("/");
  return path.join(path.dirname(found), ...inside.map(() => ".."));
}

function isSupported({ versions }: ClientFile, root: string): boolean {
  const version = versionIn(root);
  return version !== undefined && versions.some((range) => inRange(version, range));
}

function versionIn(root: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
  } catch (error) {
    swallowed(`reading the version in ${root}`, error);
    return undefined;
  }
}

/** What the require hook answers for a range like ">=4.85 <8", the only form the
 *  instrumentations use. It does not export its own check. */
export function inRange(version: string, range: string): boolean {
  const [from = 0, fromMinor = 0, below = 0] = (range.match(/\d+/g) ?? []).map(Number);
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const isPrerelease = version.includes("-");
  return !isPrerelease && major < below && (major > from || (major === from && minor >= fromMinor));
}

/**
 * `openai` 4 picks its `fetch` while it loads, and throws if the application then
 * chooses one with `import "openai/shims/web"`. So obstack is never the one that
 * loads it: it is patched if it has its `fetch`, and left alone if it has not.
 */
function choosesFetchLater(root: string): boolean {
  const registry = path.join(root, "_shims", "registry.mjs");
  return existsSync(registry) && (esModule(registry) as { kind?: unknown } | undefined)?.kind === undefined;
}

/**
 * The ES module in a file, the same copy that `import` gives. Undefined if this
 * runtime cannot tell without waiting.
 *
 * `require()` does it, except under a loader that handles `.mjs` itself, as tsx
 * does: there it gives a second copy, translated to CommonJS. Compiling the file
 * as what it is goes past that handler, to the same place in Node.
 */
function esModule(file: string): object | undefined {
  try {
    const load = Module.createRequire(file);
    let exports: unknown;
    if (load.extensions[".mjs"]) {
      const module = new Module(file) as NodeModule & { _compile(source: string, file: string, format: string): void };
      module.filename = file;
      module._compile(readFileSync(file, "utf8"), file, "module");
      exports = module.exports;
    } else {
      exports = load(file);
    }
    if (types.isModuleNamespaceObject(exports)) return exports as object;
  } catch (error) {
    swallowed(`loading ${file}`, error);
  }
  return undefined;
}
