// Writes public/third-party-notices.txt: the copyright notices and licence
// texts of the packages this app is built from. `npm run build` runs it before
// `next build`, because the minifier strips the notices out of the scripts we
// serve, and most licences (GSAP's among them) say they must stay.
//
// It lists every production package installed for this app, not only the ones
// that end up in a script. Code that a package copied from another project is
// covered only if that package carries the notice. The file isn't checked in: it
// follows the packages installed for the build, and those differ by platform
// (sharp ships a different binary for each).

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(APP, "public", "third-party-notices.txt");

// A dev dependency whose own code still reaches visitors, in the CSS.
const ALSO_SHIPPED = ["tailwindcss"];

const LICENCE_FILE = /^(un)?licen[sc]e|^copying|^notice|^copyright|^third-?party-?(notice|licen)/i;
const NOT_TEXT = /\.(c|m)?(js|ts)x?$|\.(json|map|html)$/i;

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const tidy = (text) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();

/** Node's own lookup: the nearest node_modules, going up from `from`. */
function find(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === dirname(dir)) return null;
  }
}

function installedPackages() {
  const app = readJson(join(APP, "package.json"));
  const found = new Map();
  const queue = [...Object.keys(app.dependencies), ...ALSO_SHIPPED].map((name) => ({ name, from: APP, required: true }));
  while (queue.length > 0) {
    const { name, from, required } = queue.pop();
    const dir = find(name, from);
    if (!dir) {
      if (required) throw new Error(`${name}, needed by ${from}, is not installed. Run npm ci first.`);
      continue; // an optional package, such as another platform's binary
    }
    if (found.has(dir)) continue;
    const pkg = readJson(join(dir, "package.json"));
    found.set(dir, pkg);
    const optional = pkg.optionalDependencies ?? {};
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, from: dir, required: !(dep in optional) });
    for (const dep of Object.keys(optional)) queue.push({ name: dep, from: dir, required: false });
    // Optional peers count when they are installed: Next.js uses @opentelemetry/api that way.
    for (const dep of Object.keys(pkg.peerDependencies ?? {})) queue.push({ name: dep, from: dir, required: false });
  }
  return [...found].map(([dir, pkg]) => ({ dir, pkg }));
}

/** Licence files anywhere in the package: Next.js keeps ~100 for code it bundles. */
function licenceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : licenceFiles(join(dir, entry.name));
    return entry.isFile() && LICENCE_FILE.test(entry.name) && !NOT_TEXT.test(entry.name) ? [join(dir, entry.name)] : [];
  });
}

/** The copyright comment on top of a package's code: what the minifier strips. */
function codeNotice(dir, pkg) {
  const main = join(dir, typeof pkg.main === "string" ? pkg.main : "index.js");
  if (!/\.[cm]?js$/.test(main) || !existsSync(main)) return null;
  const comment = [...readFileSync(main, "utf8").matchAll(/\/\*[*!]?([\s\S]*?)\*\//g)].find((m) => /copyright/i.test(m[1]));
  return comment ? tidy(comment[1].replace(/^[ \t]*\*? ?/gm, "")) : null;
}

/** The licence section of a package's README, if it says anything. */
function readmeNotice(dir) {
  const readme = readdirSync(dir).find((name) => /^readme(\.|$)/i.test(name));
  if (!readme) return null;
  const section = /^#+[ \t]*licen[sc](?:e|ing)\b[^\n]*\n([\s\S]*?)(?=^#|(?![\s\S]))/im.exec(tidy(readFileSync(join(dir, readme), "utf8")));
  return section && /copyright|used under the terms/i.test(section[1]) ? section[1].trim() : null;
}

const person = (p) => (typeof p === "string" ? p : [p?.name, p?.email && `<${p.email}>`].filter(Boolean).join(" "));

function describe({ pkg }) {
  const licence = typeof pkg.license === "string" ? pkg.license : (pkg.license?.type ?? pkg.licenses?.map((l) => l.type).join(" OR "));
  if (!licence) throw new Error(`${pkg.name}@${pkg.version} states no licence. Check it before you ship it.`);
  const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  return { id: `${pkg.name}@${pkg.version}`, licence, author: person(pkg.author), home: pkg.homepage ?? repository ?? "" };
}

const packages = installedPackages();
const byText = new Map();
const listed = new Map();
const withoutText = new Map();
let gsap = null;

for (const entry of packages) {
  const about = describe(entry);
  listed.set(about.id, about);
  const texts = licenceFiles(entry.dir).map((file) => ({ file, text: tidy(readFileSync(file, "utf8")) })).filter(({ text }) => text);
  // A licence file deep in a package covers only that part of it, so the package itself still needs one.
  if (!texts.some(({ file }) => dirname(file) === entry.dir)) {
    const notice = codeNotice(entry.dir, entry.pkg) ?? readmeNotice(entry.dir);
    if (notice) texts.push({ file: entry.dir, text: notice });
    else withoutText.set(about.id, about);
  }
  if (entry.pkg.name === "gsap") {
    gsap = texts.at(-1)?.text;
    continue;
  }
  for (const { file, text } of texts) {
    const part = relative(entry.dir, dirname(file)).split(sep).join("/");
    const label = part && file !== entry.dir ? `${about.id} (${part})` : about.id;
    byText.set(text, (byText.get(text) ?? new Set()).add(label));
  }
}

if (!gsap?.includes("Copyright") || !gsap.includes("https://gsap.com/standard-license")) {
  throw new Error("GSAP's copyright notice was not found in its package. Its licence says it must ship, so the build stops here.");
}

const RULE = "=".repeat(78);
const names = (ids) => [...ids].sort().join("\n");
const sections = [...byText].map(([text, ids]) => ({ ids: names(ids), text })).sort((a, b) => (a.ids < b.ids ? -1 : 1));

writeFileSync(
  OUT,
  [
    "Third-party notices for the obstack web app",
    "",
    "The web app is built from the packages below. Each keeps its own licence;",
    "obstack's licence does not replace it. The list covers every production package",
    "installed for this build, including some that no page loads. Some packages",
    "contain code from other projects; for that code, this file has only the notices",
    "those packages carry.",
    "",
    RULE,
    "GSAP (not open source; see the terms it links to)",
    RULE,
    "",
    gsap,
    "",
    RULE,
    `Packages (${listed.size}) and the licence each one states`,
    RULE,
    "",
    ...[...listed.values()].map((p) => `${p.id}: ${p.licence}`).sort(),
    "",
    RULE,
    `Packages that include no copyright notice or licence text (${withoutText.size})`,
    RULE,
    "",
    ...[...withoutText.values()].map((p) => [`${p.id}: ${p.licence}`, p.author, p.home].filter(Boolean).join(", ")).sort(),
    "",
    ...sections.flatMap(({ ids, text }) => [RULE, ids, RULE, "", text, ""]),
  ].join("\n"),
);

console.log(`third-party notices: ${listed.size} packages, ${sections.length} texts, ${withoutText.size} without one`);
