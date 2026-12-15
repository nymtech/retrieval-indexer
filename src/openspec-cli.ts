#!/usr/bin/env node
/**
 * retrieval-openspec push --target <codex checkout> --manifest <.nym-codex/manifest.json> [--root <repo root>]
 * retrieval-openspec check [--root <codex checkout>]
 * retrieval-openspec publish --target <codex checkout> --repo <name>
 *
 * `push` runs in a producer repository. It writes the producer's specifications
 * and requirement records into a codex checkout (`writeOpenspec`), and
 * `snippets/<repo>/manifest.json` with the repository, its GitHub URL, the
 * commit of HEAD and the enforced list. It refuses uncommitted changes to the
 * specifications or the manifest, because the manifest names HEAD.
 *
 * `check` runs in codex. It builds the records of each `openspec/<repo>/specs/`
 * again and compares them with `records/<repo>/openspec.jsonl` (`checkOpenspec`).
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
  const dirty = git(root, 'status', '--porcelain', '--untracked-files=all', '--', 'openspec/specs', path.relative(root, manifestFile));
  if (dirty) throw new Error(`commit or remove these changes first, or the push will not match HEAD:\n${dirty}`);
  const commit = git(root, 'rev-parse', 'HEAD');
  const { writeOpenspec } = await import('./openspec.js');
  const out = writeOpenspec({ repo: manifest.repo, specsDir: path.join(root, 'openspec', 'specs'), enforced: manifest.enforced, target: path.resolve(target) });
  const snippets = path.join(path.resolve(target), 'snippets', manifest.repo);
  fs.mkdirSync(snippets, { recursive: true });
  fs.writeFileSync(path.join(snippets, 'manifest.json'), `${JSON.stringify({ repo: manifest.repo, github: manifest.github, commit, enforced: manifest.enforced }, null, 2)}\n`);
  console.log(`openspec/${manifest.repo}/specs/: ${out.specs} specifications; records/${manifest.repo}/openspec.jsonl: ${out.records} records; commit ${commit.slice(0, 10)}`);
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
      const { checkOpenspec } = await import('./openspec.js');
      const { repos, errors } = checkOpenspec(path.resolve(flag('root') ?? '.'));
      for (const e of errors) console.error(e);
      if (errors.length) return 1;
      console.log(repos.length ? `openspec records match the specifications of ${repos.join(', ')}` : 'no openspec/<repo>/specs/ to check');
      return 0;
    }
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
    console.error('usage: retrieval-openspec push --target <codex checkout> --manifest <file> [--root <repo root>] | check [--root <codex checkout>] | publish --target <codex checkout> --repo <name>');
    return 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
