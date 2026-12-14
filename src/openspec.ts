/**
 * OpenSpec requirements as records, and their place in a codex checkout.
 *
 * A producer keeps its specifications in `openspec/specs/<spec>/spec.md`. Each
 * requirement title starts with its number: `### Requirement: NYM-REQ-00001 — <title>`.
 * The record id is `<repo>/openspec/<number>`, so it does not change when the
 * title changes. In codex, the producer's push writes the specifications to
 * `openspec/<repo>/specs/` and the records to `records/<repo>/openspec.jsonl`,
 * with the producer's authored edges as `refs`. The codex check builds the
 * records again and compares every field but `refs`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fenceTracker } from './mdx.js';

// MUST and SHALL are equal in RFC 2119; the order only picks a name for a block that has both.
const LEVELS = ['MUST', 'SHALL', 'SHOULD', 'MAY'] as const;
export type Level = (typeof LEVELS)[number];

const HEADING = '### Requirement:';
/** `<PREFIX>-REQ-NNNNN — <title>`. The prefix is one or more upper-case parts, such as NYM or NYM-VPN, and no part is REQ. */
const NUMBERED = /^((?:(?!REQ-)[A-Z][A-Z0-9]*-)+REQ-\d{5}) — (\S.*)$/;

export interface RequirementBlock {
  /** The heading text after `### Requirement: `, with the number. */
  title: string;
  /** The text up to the next heading of level 1 to 3, scenarios included, trimmed. */
  body: string;
  /** 1-indexed line of the heading. */
  line: number;
}

/** One requirement as a record. It can be assigned to a producer's prose record type. */
export interface RequirementRecord {
  id: string;
  kind: 'prose';
  authority: 'normative';
  repo: string;
  /** The spec file in the producer repository: `openspec/specs/<spec>/spec.md`. */
  path: string;
  /** The title without the number. */
  title: string;
  body: string;
  /** sha256 of `body`. */
  hash: string;
  /** Always empty from `buildRequirements`. `writeOpenspec` writes the producer's authored edges here. */
  refs: never[];
  meta: { spec: string; number: string; level: Level | null; status: 'enforced' | 'approved' };
}

export interface BuildRequirementsOptions {
  /** The producer repository, for example `nym`. */
  repo: string;
  /** The folder that holds `<spec>/spec.md`. */
  specsDir: string;
  /** The record ids that the producer lists as enforced. Each one must name a record. */
  enforced?: Iterable<string>;
}

function levelOf(text: string): Level | null {
  return LEVELS.find((k) => new RegExp(`\\b${k}\\b`).test(text)) ?? null;
}

/**
 * The requirement blocks of one spec.md, and the faults that make the cut
 * unreliable: a code fence that never closes (it hides every heading after it),
 * a requirement heading with no space after the colon, and a heading that names
 * a requirement but is not in the form `### Requirement: `.
 */
export function requirementBlocks(text: string): { blocks: RequirementBlock[]; errors: string[] } {
  const blocks: RequirementBlock[] = [];
  const errors: string[] = [];
  const fence = fenceTracker();
  let current: { title: string; lines: string[]; line: number } | null = null;
  let fenceLine = 0;
  const close = () => {
    if (current) blocks.push({ title: current.title, body: current.lines.join('\n').trim(), line: current.line });
    current = null;
  };
  text.split(/\r?\n/).forEach((line, i) => {
    const state = fence(line);
    if (state === 'open') fenceLine = i + 1;
    if (state === null && line.startsWith(HEADING)) {
      close();
      if (!line.startsWith(`${HEADING} `)) errors.push(`line ${i + 1}: put a space after "${HEADING}"`);
      current = { title: line.slice(HEADING.length).trim(), lines: [], line: i + 1 };
      return;
    }
    if (state === null && /^#{1,3}\s*requirement\b/i.test(line)) errors.push(`line ${i + 1}: a requirement heading starts with "${HEADING} "`);
    if (state === null && /^#{1,3} /.test(line)) {
      close();
      return;
    }
    current?.lines.push(line);
  });
  close();
  if (fence.isOpen()) errors.push(`line ${fenceLine}: this code fence never closes, so no requirement after it is read`);
  return { blocks, errors };
}

/** The spec folders under `specsDir` that hold a spec.md, sorted. */
function specNames(specsDir: string): string[] {
  return fs
    .readdirSync(specsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(specsDir, e.name, 'spec.md')))
    .map((e) => e.name)
    .sort();
}

/**
 * The records of every spec under `specsDir`, sorted by id, and one error line
 * for each fault. Each error line starts with the repo and the spec path in the
 * producer repository. A spec with no `## Requirements` section or no requirement
 * is a fault, and so are a missing or empty `specsDir`, a title with no number, a number
 * that two blocks share, and an enforced id that names no record.
 */
export function buildRequirements(options: BuildRequirementsOptions): { records: RequirementRecord[]; errors: string[] } {
  const { repo, specsDir } = options;
  const records: RequirementRecord[] = [];
  const errors: string[] = [];
  if (!fs.existsSync(specsDir)) return { records, errors: [`${repo}: no specs folder at ${specsDir}`] };
  const enforced = new Set(options.enforced ?? []);
  const seen = new Map<string, string>();
  const specs = specNames(specsDir);
  if (specs.length === 0) errors.push(`${repo}: no <spec>/spec.md under ${specsDir}`);
  for (const spec of specs) {
    const rel = `openspec/specs/${spec}/spec.md`;
    const text = fs.readFileSync(path.join(specsDir, spec, 'spec.md'), 'utf-8');
    const parsed = requirementBlocks(text);
    for (const e of parsed.errors) errors.push(`${repo} ${rel}: ${e}`);
    if (!/^## Requirements\s*$/m.test(text) || parsed.blocks.length === 0) errors.push(`${repo} ${rel}: needs a "## Requirements" section with at least one "${HEADING}" block`);
    for (const block of parsed.blocks) {
      const at = `${repo} ${rel}:${block.line}`;
      const m = block.title.match(NUMBERED);
      if (!m) {
        errors.push(/-REQ-\d/.test(block.title)
          ? `${at}: requirement "${block.title}" needs "<PREFIX>-REQ-NNNNN — <title>": a 5-digit number, then a space, an em dash and a space`
          : `${at}: requirement "${block.title}" has no number; run the producer's id tool to give it one`);
        continue;
      }
      const [, number, title] = m;
      if (seen.has(number)) {
        errors.push(`${at}: ${number} is also on ${seen.get(number)}`);
        continue;
      }
      seen.set(number, at);
      const id = `${repo}/openspec/${number}`;
      records.push({
        id,
        kind: 'prose',
        authority: 'normative',
        repo,
        path: rel,
        title,
        body: block.body,
        hash: crypto.createHash('sha256').update(block.body).digest('hex'),
        refs: [],
        meta: { spec, number, level: levelOf(`${title}\n${block.body}`), status: enforced.has(id) ? 'enforced' : 'approved' },
      });
    }
  }
  const ids = new Set(records.map((r) => r.id));
  for (const id of enforced) if (!ids.has(id)) errors.push(`${repo}: the enforced id ${id} names no requirement`);
  records.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { records, errors };
}

/** An authored edge from a requirement: the target id and the relation. */
export interface RequirementRef {
  id: string;
  rel: string;
}

/** One record on each line, in the given order, with a final newline when there is a record. */
export function recordsJsonl(records: ReadonlyArray<Omit<RequirementRecord, 'refs'> & { refs: readonly RequirementRef[] }>): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
}

export interface WriteOpenspecOptions extends BuildRequirementsOptions {
  /** The root of a codex checkout. */
  target: string;
  /** The producer's authored edges from each requirement id. Each key must name a requirement. */
  refs?: ReadonlyMap<string, readonly RequirementRef[]>;
}

/**
 * Writes a producer's specifications and records into a codex checkout:
 * `openspec/<repo>/specs/<spec>/spec.md` and `records/<repo>/openspec.jsonl`.
 * Both are replaced in full, so a deleted spec leaves codex. `refs` become the
 * records' refs. Throws, before it changes anything, when the records have an
 * error or `refs` names an id that is not a requirement.
 */
export function writeOpenspec(options: WriteOpenspecOptions): { specs: number; records: number } {
  const { repo, specsDir, target } = options;
  const { records, errors } = buildRequirements(options);
  const refs = options.refs ?? new Map<string, readonly RequirementRef[]>();
  const ids = new Set(records.map((r) => r.id));
  for (const id of refs.keys()) if (!ids.has(id)) errors.push(`${repo}: an edge starts at ${id}, which names no requirement`);
  if (errors.length) throw new Error(`the specifications of ${repo} have errors:\n${errors.join('\n')}`);
  const specsOut = path.join(target, 'openspec', repo, 'specs');
  fs.rmSync(specsOut, { recursive: true, force: true });
  const specs = specNames(specsDir);
  for (const spec of specs) {
    fs.mkdirSync(path.join(specsOut, spec), { recursive: true });
    fs.copyFileSync(path.join(specsDir, spec, 'spec.md'), path.join(specsOut, spec, 'spec.md'));
  }
  const recordsOut = path.join(target, 'records', repo);
  fs.rmSync(recordsOut, { recursive: true, force: true });
  fs.mkdirSync(recordsOut, { recursive: true });
  fs.writeFileSync(path.join(recordsOut, 'openspec.jsonl'), recordsJsonl(records.map((r) => ({ ...r, refs: [...(refs.get(r.id) ?? [])] }))));
  return { specs: specs.length, records: records.length };
}

/** A committed records line: an object whose `refs` is a list of `{ id, rel }`. */
function isRecordLine(r: unknown): r is Omit<RequirementRecord, 'refs'> & { refs: RequirementRef[] } {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return false;
  const refs = (r as { refs?: unknown }).refs;
  return Array.isArray(refs) && refs.every((e) => typeof e === 'object' && e !== null && typeof e.id === 'string' && typeof e.rel === 'string');
}

/** The enforced list in `snippets/<repo>/manifest.json` of a codex checkout, or none. */
function codexEnforced(root: string, repo: string): string[] {
  const file = path.join(root, 'snippets', repo, 'manifest.json');
  if (!fs.existsSync(file)) return [];
  const enforced = (JSON.parse(fs.readFileSync(file, 'utf-8')) as { enforced?: unknown }).enforced ?? [];
  if (!Array.isArray(enforced) || !enforced.every((e) => typeof e === 'string')) throw new Error(`snippets/${repo}/manifest.json: "enforced" must be a list of ids`);
  return enforced;
}

/**
 * The codex check: for each `openspec/<repo>/specs/`, build the records again,
 * with the enforced list from `snippets/<repo>/manifest.json`, and compare them
 * with `records/<repo>/openspec.jsonl`: every field but `refs` must be equal, in
 * the same order, and the file must be in the form `recordsJsonl` writes. The
 * targets of `refs` are the archive check's job; their form is checked here. Also
 * fails on a records folder with no specifications, and on a root that is not a
 * folder. Returns the repositories it checked and one error line for each fault.
 */
export function checkOpenspec(root: string): { repos: string[]; errors: string[] } {
  const errors: string[] = [];
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return { repos: [], errors: [`${root} is not a folder`] };
  const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
  const repos = list(path.join(root, 'openspec')).filter((repo) => fs.existsSync(path.join(root, 'openspec', repo, 'specs')));
  for (const repo of list(path.join(root, 'records'))) if (!repos.includes(repo)) errors.push(`records/${repo}/: there is no openspec/${repo}/specs/`);
  for (const repo of repos) {
    const built = buildRequirements({ repo, specsDir: path.join(root, 'openspec', repo, 'specs'), enforced: codexEnforced(root, repo) });
    errors.push(...built.errors);
    const file = path.join(root, 'records', repo, 'openspec.jsonl');
    if (!fs.existsSync(file)) {
      errors.push(`records/${repo}/openspec.jsonl is missing; the push of ${repo} writes it`);
      continue;
    }
    const committed = fs.readFileSync(file, 'utf-8');
    let lines: unknown[];
    try {
      lines = committed.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      errors.push(`records/${repo}/openspec.jsonl: a line is not JSON; push ${repo} again`);
      continue;
    }
    const bad = lines.findIndex((r) => !isRecordLine(r));
    if (bad !== -1) {
      errors.push(`records/${repo}/openspec.jsonl: record ${bad + 1} is not an object with a "refs" list of { id, rel }; push ${repo} again`);
      continue;
    }
    const parsed = lines as (Omit<RequirementRecord, 'refs'> & { refs: RequirementRef[] })[];
    const withoutRefs = (r: object) => JSON.stringify({ ...r, refs: undefined });
    const want = new Map(built.records.map((r) => [r.id, withoutRefs(r)]));
    const have = new Map(parsed.map((r) => [r.id, withoutRefs(r)]));
    const differ = [...new Set([...want.keys(), ...have.keys()])].filter((id) => want.get(id) !== have.get(id)).sort();
    if (differ.length) errors.push(`records/${repo}/openspec.jsonl differs from the records of openspec/${repo}/specs/ (ids that differ: ${differ.length}; first: ${differ.slice(0, 5).join(', ')}); push ${repo} again`);
    else if (committed !== recordsJsonl(parsed) || parsed.length !== built.records.length || parsed.some((r, i) => r.id !== built.records[i].id)) errors.push(`records/${repo}/openspec.jsonl is not sorted by id, one record on each line; push ${repo} again`);
  }
  return { repos, errors };
}
