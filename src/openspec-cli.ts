#!/usr/bin/env node
/**
 * retrieval-openspec push --target <codex checkout> --manifest <.nym-codex/manifest.json> [--root <repo root>]
 * retrieval-openspec check [--root <codex checkout>]
 * retrieval-openspec publish --target <codex checkout> --repo <name>
 * retrieval-openspec specs check --repo <name> [--root <repo root>]
 * retrieval-openspec specs init [--root <repo root>]
 *
 * `push` runs in a producer repository. It writes the producer's OpenSpec
 * specifications and requirement records (`writeOpenspec`) and its
 * `docs/specs/` tree (`writeSpecifications`) into a codex checkout, each when
 * the producer has it, and `snippets/<repo>/manifest.json` with the repository,
 * its GitHub URL, the commit of HEAD and the enforced list. It refuses
 * uncommitted changes to the sources or the manifest, because the manifest
 * names HEAD.
 *
 * `check` runs in codex. It builds the records of each `openspec/<repo>/specs/`
 * again and compares them with `records/<repo>/openspec.jsonl` (`checkOpenspec`),
 * and checks each producer's `specifications/<repo>/` (`checkCodexSpecifications`).
 *
 * `specs check` checks a producer's `docs/specs/` as the push does. `specs init`
 * writes the stub README into each leaf section that does not exist.
 *
 * `publish` runs in a producer's CI after `push` (`publish.ts`). It reads the
 * GitHub token from GH_TOKEN, and uses it for the API and for the git pushes. It
 * loads no third-party module, so only Node and this package see the token.
 *
 * Each exits 1 on an error.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubApi, publish } from './publish.js';

interface ProducerManifest {
  repo: string;
  github: string;
  enforced?: string[];
}

const git = (root: string, ...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf-8' }).trim();

function readManifest(file: string): ProducerManifest {
  const m = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<ProducerManifest>;
  if (typeof m.repo !== 'string' || typeof m.github !== 'string') throw new Error(`${file}: needs "repo" and "github"`);
  if (!m.github.startsWith('https://github.com/')) throw new Error(`${file}: "github" must be the repository's https://github.com/ URL`);
  if (m.enforced !== undefined && !(Array.isArray(m.enforced) && m.enforced.every((e) => typeof e === 'string'))) throw new Error(`${file}: "enforced" must be a list of ids`);
  return { repo: m.repo, github: m.github, enforced: m.enforced ?? [] };
}

async function push(flag: (name: string) => string | undefined): Promise<void> {
  const target = flag('target');
  const manifestArg = flag('manifest');
  if (!target || !manifestArg) throw new Error('push needs --target <codex checkout> and --manifest <.nym-codex/manifest.json>');
  const root = path.resolve(flag('root') ?? git(process.cwd(), 'rev-parse', '--show-toplevel'));
  const manifestFile = path.resolve(root, manifestArg);
  const manifest = readManifest(manifestFile);
  const specsDir = path.join(root, 'openspec', 'specs');
  const docsSpecs = path.join(root, 'docs', 'specs');
  if (!fs.existsSync(specsDir) && !fs.existsSync(docsSpecs)) throw new Error(`${root} has neither openspec/specs/ nor docs/specs/; the push has nothing to send`);
  const dirty = git(root, 'status', '--porcelain', '--untracked-files=all', '--', 'openspec/specs', 'docs/specs', path.relative(root, manifestFile));
  if (dirty) throw new Error(`commit or remove these changes first, or the push will not match HEAD:\n${dirty}`);
  const commit = git(root, 'rev-parse', 'HEAD');
  const out = path.resolve(target);
  const { checkSpecifications, writeSpecifications } = await import('./specifications.js');
  if (fs.existsSync(docsSpecs)) {
    const { errors } = checkSpecifications({ dir: docsSpecs, repo: manifest.repo, label: 'docs/specs' });
    if (errors.length) throw new Error(`docs/specs/ has errors:\n${errors.join('\n')}`);
  }
  // A source that the producer no longer has leaves codex too: its paths are removed, as a deleted file inside a source is.
  if (fs.existsSync(specsDir)) {
    const { writeOpenspec } = await import('./openspec.js');
    const written = writeOpenspec({ repo: manifest.repo, specsDir, enforced: manifest.enforced, target: out });
    console.log(`openspec/${manifest.repo}/specs/: ${written.specs} specifications; records/${manifest.repo}/openspec.jsonl: ${written.records} records`);
  } else {
    for (const gone of [path.join(out, 'openspec', manifest.repo, 'specs'), path.join(out, 'records', manifest.repo)]) fs.rmSync(gone, { recursive: true, force: true });
  }
  if (fs.existsSync(docsSpecs)) {
    const written = writeSpecifications({ repo: manifest.repo, dir: docsSpecs, target: out });
    for (const w of written.warnings) console.warn(`warning: ${w}`);
    console.log(`specifications/${manifest.repo}/: ${written.pages} pages`);
  } else {
    fs.rmSync(path.join(out, 'specifications', manifest.repo), { recursive: true, force: true });
  }
  const snippets = path.join(out, 'snippets', manifest.repo);
  fs.mkdirSync(snippets, { recursive: true });
  fs.writeFileSync(path.join(snippets, 'manifest.json'), `${JSON.stringify({ repo: manifest.repo, github: manifest.github, commit, enforced: manifest.enforced }, null, 2)}\n`);
  console.log(`snippets/${manifest.repo}/manifest.json: commit ${commit.slice(0, 10)}`);
}

async function specs(sub: string | undefined, flag: (name: string) => string | undefined): Promise<number> {
  const root = path.resolve(flag('root') ?? git(process.cwd(), 'rev-parse', '--show-toplevel'));
  const dir = path.join(root, 'docs', 'specs');
  const { checkSpecifications, initSpecifications } = await import('./specifications.js');
  if (sub === 'init') {
    const written = initSpecifications(dir);
    console.log(`docs/specs/: wrote the stub README of ${written.length} leaf sections`);
    if (!fs.existsSync(path.join(dir, 'README.md'))) console.log('docs/specs/README.md is missing: write the hub README (codex/taxonomy/README.md, Hub README)');
    return 0;
  }
  const repo = flag('repo');
  if (sub !== 'check' || !repo) throw new Error('usage: retrieval-openspec specs check --repo <name> [--root <repo root>] | specs init [--root <repo root>]');
  const { pages, errors, warnings } = checkSpecifications({ dir, repo, label: 'docs/specs' });
  for (const w of warnings) console.warn(`warning: ${w}`);
  for (const e of errors) console.error(e);
  console.log(errors.length ? `docs/specs/: ${errors.length} errors` : `docs/specs/: ${pages.length} pages, the tree matches the taxonomy`);
  return errors.length ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`);
    return i === -1 ? undefined : rest[i + 1];
  };
  try {
    if (command === 'push') {
      await push(flag);
      return 0;
    }
    if (command === 'check') {
      const root = path.resolve(flag('root') ?? '.');
      const { checkOpenspec } = await import('./openspec.js');
      const { checkCodexSpecifications } = await import('./specifications.js');
      const openspec = checkOpenspec(root);
      const specifications = fs.statSync(root, { throwIfNoEntry: false })?.isDirectory() ? checkCodexSpecifications(root) : { repos: [], errors: [], warnings: [] };
      for (const w of specifications.warnings) console.warn(`warning: ${w}`);
      const errors = [...openspec.errors, ...specifications.errors];
      for (const e of errors) console.error(e);
      if (errors.length) return 1;
      console.log(openspec.repos.length ? `openspec records match the specifications of ${openspec.repos.join(', ')}` : 'no openspec/<repo>/specs/ to check');
      console.log(specifications.repos.length ? `the specifications of ${specifications.repos.join(', ')} match the taxonomy` : 'no producer specifications/<repo>/ to check');
      return 0;
    }
    if (command === 'specs') return await specs(rest[0], flag);
    if (command === 'publish') {
      const target = flag('target');
      const repo = flag('repo');
      const token = process.env.GH_TOKEN;
      if (!target || !repo || !token) throw new Error('publish needs --target <codex checkout>, --repo <name> and GH_TOKEN');
      const remote = git(target, 'remote', 'get-url', 'origin');
      const codex = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote)?.[1];
      if (!codex) throw new Error(`the origin of ${target} is not a GitHub repository: ${remote}`);
      console.log(await publish({ target: path.resolve(target), repo, codex, api: githubApi(token), token }));
      return 0;
    }
    console.error('usage: retrieval-openspec push --target <codex checkout> --manifest <file> [--root <repo root>] | check [--root <codex checkout>] | publish --target <codex checkout> --repo <name> | specs check --repo <name> [--root <repo root>] | specs init [--root <repo root>]');
    return 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
