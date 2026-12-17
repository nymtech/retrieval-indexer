/**
 * The specifications source of codex: the taxonomy that `codex/taxonomy/` in
 * codex defines. A producer keeps its pages in a fixed tree under `docs/specs/`.
 * Its push copies the tree to `specifications/<repo>/` in codex, and codex
 * checks the copy with the same rules. The id of a file is
 * `<repo>/<path under docs/specs/, no extension>`. Its frontmatter holds only
 * `master` (one id in another producer) and `refs` (a list of `{ id, rel }`).
 * A missing target of either gives a warning, never an error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './mdx.js';

/** The relation list of D4c in the nym OpenSpec change `add-codex-snippets`. Closed. */
export const RELS = ['cites', 'relates-to', 'depends-on', 'realises', 'specialises', 'observes', 'mitigates', 'assessed-against'] as const;

/** A leaf section: its path under the root, the name its stub README gives it, and its "Filled from" list. */
export interface Leaf {
  path: string;
  name: string;
  filledFrom: string;
}

/** The leaf sections in the order of the tree in `codex/taxonomy/README.md`. */
export const LEAVES: readonly Leaf[] = [
  { path: 'intent/overview', name: 'Overview', filledFrom: 'documents' },
  { path: 'intent/five-ws/what', name: 'What', filledFrom: 'documents' },
  { path: 'intent/five-ws/who', name: 'Who', filledFrom: 'documents' },
  { path: 'intent/five-ws/when', name: 'When', filledFrom: 'documents' },
  { path: 'intent/five-ws/where', name: 'Where', filledFrom: 'documents' },
  { path: 'intent/five-ws/why', name: 'Why', filledFrom: 'documents' },
  { path: 'intent/value-proposition', name: 'Value proposition', filledFrom: 'documents' },
  { path: 'intent/stakeholders', name: 'Stakeholders', filledFrom: 'documents' },
  { path: 'intent/high-level-definitions/threat-model', name: 'Threat model', filledFrom: 'documents, mockups, Jira, Confluence' },
  { path: 'intent/high-level-definitions/user-journeys', name: 'High-level user journeys', filledFrom: 'documents, mockups, Jira, Confluence' },
  { path: 'intent/high-level-definitions/interactions-and-flows', name: 'High-level interactions and flows', filledFrom: 'documents, mockups, Jira, Confluence' },
  { path: 'intent/high-level-definitions/components', name: 'High-level components', filledFrom: 'documents, mockups, Jira, Confluence' },
  { path: 'intent/high-level-definitions/features', name: 'High-level features', filledFrom: 'documents, mockups, Jira, Confluence' },
  { path: 'intent/high-level-definitions/risks', name: 'Risks', filledFrom: 'documents, risk register, issues' },
  { path: 'intent/measurements-and-metrics', name: 'Measurements and metrics', filledFrom: 'documents, issues, monitoring metrics' },
  { path: 'structure/interfaces/definitions', name: 'Interface definitions', filledFrom: 'code, documents' },
  { path: 'structure/interfaces/linting', name: 'Interface linting', filledFrom: 'code' },
  { path: 'structure/interfaces/verification', name: 'Interface verification', filledFrom: 'code' },
  { path: 'structure/formal-verification/descriptions', name: 'Formal descriptions', filledFrom: 'code, documents' },
  { path: 'structure/formal-verification/tools', name: 'Formal verification tools', filledFrom: 'code, documents' },
  { path: 'behaviour/user-journeys', name: 'User journeys', filledFrom: 'documents, Jira, Confluence' },
  { path: 'behaviour/user-stories', name: 'User stories', filledFrom: 'documents, features' },
  { path: 'behaviour/features', name: 'Features', filledFrom: 'code, then documents' },
  { path: 'behaviour/technical-details', name: 'Technical details', filledFrom: 'OpenSpec, code' },
  { path: 'behaviour/components', name: 'Components', filledFrom: 'code, OpenSpec' },
  { path: 'behaviour/flows', name: 'Flows', filledFrom: 'code, cross-checked with OpenSpec scenarios' },
  { path: 'behaviour/platforms', name: 'Platforms', filledFrom: 'code' },
  { path: 'behaviour/test-coverage', name: 'Test coverage', filledFrom: 'test sources in code' },
  { path: 'behaviour/test-coverage-gap-analysis', name: 'Test coverage gap analysis', filledFrom: 'test sources in code' },
  { path: 'behaviour/release-history', name: 'Release history', filledFrom: 'git tags and changelog files' },
];

/** The first segments under `<repo>/` of a specification id. */
export const PARTS = ['intent', 'structure', 'behaviour'] as const;

const STUB = 'This producer has no content for this section.';
const IMAGES = new Set(['.png', '.jpg', '.svg']);
const ID = /^[^/\s]+\/\S+$/;

/** Each directory above the leaves (the root '', the parts and the groups), with its child directories. */
const BRANCHES = new Map<string, Set<string>>();
for (const leaf of LEAVES) {
  const segments = leaf.path.split('/');
  segments.forEach((segment, i) => {
    const parent = segments.slice(0, i).join('/');
    if (!BRANCHES.has(parent)) BRANCHES.set(parent, new Set());
    BRANCHES.get(parent)!.add(segment);
  });
}

/** The text of the stub README of a leaf with no content. */
export function stubReadme(leaf: Leaf): string {
  return `# ${leaf.name}\n\n${STUB}\n\nSources that would fill it: ${leaf.filledFrom}.\n`;
}

/**
 * The leaf section of an id, for example `behaviour/components` for
 * `nym/behaviour/components/mixnet-client/README`: the leaf path that the id
 * after `<repo>/` equals or starts with. Undefined for an id outside the tree,
 * such as a requirement or a snippet.
 */
export function leafOf(id: string): string | undefined {
  const rest = id.slice(id.indexOf('/') + 1);
  return LEAVES.find((leaf) => rest === leaf.path || rest.startsWith(`${leaf.path}/`))?.path;
}

/** One `.md` file of the tree. `file` is its path under the root. `leaf` is undefined for the hub README. */
export interface SpecPage {
  id: string;
  file: string;
  leaf?: string;
  master?: string;
  refs: { id: string; rel: string }[];
}

export interface ReadSpecificationsOptions {
  /** The root of the tree: `docs/specs/` in a producer, `specifications/<repo>/` in codex. */
  dir: string;
  repo: string;
  /** How error lines name the root, for example `docs/specs`. */
  label: string;
}

const posix = (p: string) => p.split(path.sep).join('/');

/** Every file under `dir`, as paths relative to `dir`, sorted. Other entries (links, sockets) are errors. */
function filesUnder(dir: string, label: string, errors: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const rel = posix(path.relative(dir, path.join(entry.parentPath, entry.name)));
    if (entry.isFile()) out.push(rel);
    else if (!entry.isDirectory()) errors.push(`${label}/${rel}: not a file or a directory`);
  }
  return out.sort();
}

/** The relative link targets of a page, resolved against the page's directory. A target that is not a valid URI is an error that names the page. */
function linkedFiles(page: string, text: string, at: string, errors: string[]): string[] {
  const targets = [...text.matchAll(/\]\(\s*<?([^)\s>]+)/g), ...text.matchAll(/\bsrc=["']([^"']+)["']/g)].map((m) => m[1]);
  const out: string[] = [];
  for (const t of targets.filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t) && !t.startsWith('/') && !t.startsWith('#'))) {
    try {
      out.push(path.posix.normalize(path.posix.join(path.posix.dirname(page), decodeURI(t.split(/[?#]/)[0]))));
    } catch {
      errors.push(`${at}: the link target ${t} is not a valid URI; encode "%" as %25`);
    }
  }
  return out;
}

function readPage(o: ReadSpecificationsOptions, file: string, leaf: string | undefined, errors: string[]): SpecPage {
  const at = `${o.label}/${file}`;
  const page: SpecPage = { id: `${o.repo}/${file.replace(/\.md$/, '')}`, file, leaf, refs: [] };
  let data: Record<string, unknown>;
  try {
    data = parseFrontmatter(fs.readFileSync(path.join(o.dir, file), 'utf-8')).data;
  } catch (e) {
    errors.push(`${at}: the frontmatter is not YAML (${(e as Error).message.split('\n')[0]})`);
    return page;
  }
  for (const key of Object.keys(data)) if (key !== 'master' && key !== 'refs') errors.push(`${at}: frontmatter field "${key}"; only "master" and "refs" are allowed`);
  if (data.master !== undefined) {
    if (typeof data.master !== 'string' || !ID.test(data.master)) errors.push(`${at}: "master" must be one id, <repo>/<path>`);
    else if (data.master.startsWith(`${o.repo}/`)) errors.push(`${at}: "master" names ${data.master}; the master is in another producer`);
    else page.master = data.master;
  }
  if (data.refs !== undefined) {
    if (!Array.isArray(data.refs)) errors.push(`${at}: "refs" must be a list of { id, rel }`);
    else
      data.refs.forEach((ref: unknown, i) => {
        const r = ref as Record<string, unknown>;
        if (typeof ref !== 'object' || ref === null || Array.isArray(ref) || Object.keys(r).some((k) => k !== 'id' && k !== 'rel')) errors.push(`${at}: refs entry ${i + 1} must be { id, rel }`);
        else if (typeof r.id !== 'string' || !ID.test(r.id)) errors.push(`${at}: refs entry ${i + 1}: "id" must be a codex id, <repo>/<path>`);
        else if (!(RELS as readonly unknown[]).includes(r.rel)) errors.push(`${at}: refs entry ${i + 1} (${r.id}): "rel" ${JSON.stringify(r.rel)} is not one of ${RELS.join(', ')}`);
        else page.refs.push({ id: r.id, rel: r.rel as string });
      });
  }
  return page;
}

/**
 * Reads a tree and checks its shape and frontmatter. Error lines name the file
 * under `label`:
 * - the root holds `README.md` (the hub) and the three parts; a part or a group
 *   holds its fixed child directories and no files; every leaf exists;
 * - a leaf is not empty, and holds the stub README only when it holds nothing else;
 * - a file is `.md`; a file of another type has a sibling `.md` with the same
 *   stem in its directory, or is an image (`.png`, `.jpg`, `.svg`) that a page
 *   of its leaf links;
 * - frontmatter has only `master` (one id of another producer) and `refs`
 *   (`{ id, rel }`, `rel` from `RELS`).
 * Targets are not looked up here (`targetWarnings`).
 */
export function readSpecifications(o: ReadSpecificationsOptions): { pages: SpecPage[]; errors: string[] } {
  const errors: string[] = [];
  const pages: SpecPage[] = [];
  if (!fs.statSync(o.dir, { throwIfNoEntry: false })?.isDirectory()) return { pages, errors: [`${o.label}/: missing`] };
  const visit = (rel: string): void => {
    const children = BRANCHES.get(rel);
    if (!children) return visitLeaf(rel);
    const at = (name: string) => `${o.label}/${rel ? `${rel}/` : ''}${name}`;
    const entries = fs.readdirSync(path.join(o.dir, rel), { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && children.has(e.name)) visit(rel ? `${rel}/${e.name}` : e.name);
      else if (e.isDirectory()) errors.push(`${at(e.name)}/: not a section; the directory names are fixed (codex/taxonomy/README.md, Tree)`);
      else if (rel === '' && e.name === 'README.md') pages.push(readPage(o, 'README.md', undefined, errors));
      else errors.push(`${at(e.name)}: ${rel ? 'a part or a group holds only its section directories' : 'the root holds only README.md, intent/, structure/ and behaviour/'}`);
    }
    for (const name of children) if (!entries.some((e) => e.isDirectory() && e.name === name)) errors.push(`${at(name)}/: missing; every leaf exists, and a leaf with no content holds the stub README`);
    if (rel === '' && !entries.some((e) => e.isFile() && e.name === 'README.md')) errors.push(`${o.label}/README.md: missing; the hub README lists the sections`);
  };
  const visitLeaf = (leaf: string): void => {
    const files = filesUnder(path.join(o.dir, leaf), `${o.label}/${leaf}`, errors);
    if (!files.length) {
      errors.push(`${o.label}/${leaf}/: empty; a leaf with no content holds the stub README`);
      return;
    }
    if (files.length > 1 && files.includes('README.md') && fs.readFileSync(path.join(o.dir, leaf, 'README.md'), 'utf-8').includes(STUB)) {
      errors.push(`${o.label}/${leaf}/README.md: the stub README of a leaf that has pages; remove the stub`);
    }
    const linked = new Set<string>();
    for (const file of files.filter((f) => f.endsWith('.md'))) {
      pages.push(readPage(o, `${leaf}/${file}`, leaf, errors));
      for (const target of linkedFiles(file, fs.readFileSync(path.join(o.dir, leaf, file), 'utf-8'), `${o.label}/${leaf}/${file}`, errors)) linked.add(target);
    }
    for (const file of files.filter((f) => !f.endsWith('.md'))) {
      const ext = path.posix.extname(file).toLowerCase();
      const sibling = `${path.posix.join(path.posix.dirname(file), path.posix.parse(file).name)}.md`;
      if (!files.includes(sibling) && !(IMAGES.has(ext) && linked.has(file))) {
        errors.push(`${o.label}/${leaf}/${file}: ${IMAGES.has(ext) ? `an image with no ${path.posix.basename(sibling)} beside it, which no page of its leaf links` : `not a page; a file other than .md needs ${path.posix.basename(sibling)} beside it`}`);
      }
    }
  };
  visit('');
  return { pages, errors };
}

/**
 * Warnings for the targets of `master` and `refs`. With `known` (in codex: every
 * specification page and record id), each target must be one of the pages or of
 * `known`. Without it (in a producer), only a target in this producer's own tree
 * is looked up, because the other ids live in codex. Also warns when `master`
 * names a page of another leaf section.
 */
export function targetWarnings(pages: readonly SpecPage[], repo: string, label: string, known?: ReadonlySet<string>): string[] {
  const ids = new Set(pages.map((p) => p.id));
  const own = (id: string) => (PARTS as readonly string[]).some((part) => id.startsWith(`${repo}/${part}/`));
  const missing = (id: string) => !ids.has(id) && (known ? !known.has(id) : own(id));
  const warnings: string[] = [];
  for (const page of pages) {
    const at = `${label}/${page.file}`;
    if (page.master && missing(page.master)) warnings.push(`${at}: "master" ${page.master} is not in codex yet`);
    if (page.master && leafOf(page.master) !== page.leaf) warnings.push(`${at}: "master" ${page.master} is in section ${leafOf(page.master) ?? '(none)'}, this page in ${page.leaf ?? '(the hub)'}`);
    for (const ref of page.refs) if (missing(ref.id)) warnings.push(`${at}: refs target ${ref.id} is not in codex yet`);
  }
  return warnings;
}

/** The producer check: `readSpecifications`, then `targetWarnings` against the producer's own tree. */
export function checkSpecifications(o: ReadSpecificationsOptions): { pages: SpecPage[]; errors: string[]; warnings: string[] } {
  const { pages, errors } = readSpecifications(o);
  return { pages, errors, warnings: targetWarnings(pages, o.repo, o.label) };
}

/**
 * Writes the stub README into each leaf of `dir` that does not exist, and
 * creates the parts and groups on the way. Changes no existing leaf. Returns the
 * leaves it wrote.
 */
export function initSpecifications(dir: string): string[] {
  const written: string[] = [];
  for (const leaf of LEAVES) {
    const out = path.join(dir, leaf.path);
    if (fs.existsSync(out)) continue;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'README.md'), stubReadme(leaf));
    written.push(leaf.path);
  }
  return written;
}

export interface WriteSpecificationsOptions {
  repo: string;
  /** The producer's `docs/specs/`. */
  dir: string;
  /** The root of a codex checkout. */
  target: string;
}

/**
 * Replaces `specifications/<repo>/` in the codex checkout with a copy of the
 * producer's tree. Throws, before it changes anything, when `checkSpecifications`
 * gives an error. Returns the number of pages and the warnings.
 */
export function writeSpecifications(o: WriteSpecificationsOptions): { pages: number; warnings: string[] } {
  const { pages, errors, warnings } = checkSpecifications({ dir: o.dir, repo: o.repo, label: 'docs/specs' });
  if (errors.length) throw new Error(`docs/specs/ of ${o.repo} has errors:\n${errors.join('\n')}`);
  const out = path.join(o.target, 'specifications', o.repo);
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(o.dir, out, { recursive: true });
  return { pages: pages.length, warnings };
}

/** The ids of the records in `records/<repo>/*.jsonl` and `snippets/<repo>/*.jsonl`, each with its file. Lines that do not parse are skipped: the archive check reports them. */
function recordIds(root: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const top of ['records', 'snippets']) {
    const base = path.join(root, top);
    if (!fs.existsSync(base)) continue;
    for (const repo of fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      for (const name of fs.readdirSync(path.join(base, repo.name)).filter((n) => n.endsWith('.jsonl'))) {
        for (const line of fs.readFileSync(path.join(base, repo.name, name), 'utf-8').split('\n')) {
          try {
            const id = (JSON.parse(line) as { id?: unknown }).id;
            if (typeof id === 'string') ids.set(id, `${top}/${repo.name}/${name}`);
          } catch {
            // not a record line
          }
        }
      }
    }
  }
  return ids;
}

/**
 * The codex check. Checks each `specifications/<repo>/` that the owners file
 * (`.github/snippet-owners.json`) gives to a producer, so the codex-owned trees
 * beside them are left alone. Fails when a page id is also a record id.
 * Warns on each target that is not a page or a record id in codex.
 */
export function checkCodexSpecifications(root: string): { repos: string[]; errors: string[]; warnings: string[] } {
  const ownersFile = path.join(root, '.github', 'snippet-owners.json');
  const owners = fs.existsSync(ownersFile) ? (JSON.parse(fs.readFileSync(ownersFile, 'utf-8')) as { path?: unknown }[]) : [];
  const repos = owners
    .map((o) => (typeof o.path === 'string' ? /^specifications\/([^/]+)\/$/.exec(o.path)?.[1] : undefined))
    .filter((r): r is string => r !== undefined && fs.existsSync(path.join(root, 'specifications', r)))
    .sort();
  const errors: string[] = [];
  const trees = repos.map((repo) => {
    const label = `specifications/${repo}`;
    const read = readSpecifications({ dir: path.join(root, label), repo, label });
    errors.push(...read.errors);
    return { repo, label, pages: read.pages };
  });
  const records = recordIds(root);
  const known = new Set([...records.keys(), ...trees.flatMap((t) => t.pages.map((p) => p.id))]);
  for (const t of trees) for (const p of t.pages) if (records.has(p.id)) errors.push(`${t.label}/${p.file}: id ${p.id} is also a record of ${records.get(p.id)}`);
  return { repos, errors, warnings: trees.flatMap((t) => targetWarnings(t.pages, t.repo, t.label, known)) };
}
