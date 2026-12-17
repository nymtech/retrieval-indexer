import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Api, CODEX_CHECKS, publish } from './publish.js';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf-8' }).trim();
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
const write = (root: string, file: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const OWNERS = JSON.stringify(
  ['nym', 'nym-vpn-client'].flatMap((owner) => ['snippets', 'openspec'].map((dir) => ({ path: `${dir}/${owner}/`, owner, visibility: 'public' }))),
);
const NEW = 'b'.repeat(40);
const manifest = (commit: string): string => JSON.stringify({ repo: 'nym', github: 'https://github.com/nymtech/nym', commit });

/** A bare codex with one commit on main, and a checkout of it with nym's paths written for commit NEW. */
function codex(seed: Record<string, string> = {}): { origin: string; target: string } {
  const origin = tmp();
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const first = tmp();
  git(first, 'init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries({ '.github/snippet-owners.json': OWNERS, ...seed })) write(first, file, text);
  git(first, 'add', '.');
  git(first, 'commit', '-q', '-m', 'seed');
  git(first, 'push', '-q', origin, 'main');
  const target = tmp();
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${origin}`, target]);
  git(target, 'config', 'user.name', 't');
  git(target, 'config', 'user.email', 't@t');
  write(target, 'snippets/nym/manifest.json', manifest(NEW));
  write(target, 'openspec/nym/specs/x/spec.md', 'spec\n');
  return { origin, target };
}

const job = (id: number, name: string, conclusion: string) => ({ id, name, status: 'completed', conclusion });
/** One workflow run for any commit, with the given jobs. */
const actions = (jobs: ReturnType<typeof job>[], status = 'ahead'): Api => async (route) =>
  route.includes('/compare/') ? { status } : route.includes('/jobs') ? { jobs } : { workflow_runs: [{ id: 1 }] };
const passing = (status = 'ahead'): Api => actions(CODEX_CHECKS.map((name, id) => job(id, name, 'success')), status);
const heads = (origin: string): string[] => git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n');
const options = { repo: 'nym', codex: 'nymtech/codex', pollMs: 1, timeoutMs: 1000 };

describe('publish', () => {
  it('fast-forwards main to the checked commit and deletes the push branch', async () => {
    const { origin, target } = codex();
    await expect(publish({ ...options, target, api: passing() })).resolves.toContain(`nym ${NEW}`);
    expect(git(origin, 'log', '-1', '--format=%s', 'main')).toBe(`nym ${NEW}`);
    expect(git(origin, 'show', 'main:openspec/nym/specs/x/spec.md')).toBe('spec');
    expect(heads(origin)).toEqual(['refs/heads/main']);
  });

  it('pushes nothing for a repository that is not on the public list, or for an older commit', async () => {
    const off = codex();
    await expect(publish({ ...options, target: off.target, repo: 'other', api: passing() })).rejects.toThrow('not on the public list');
    expect(heads(off.origin)).toEqual(['refs/heads/main']);

    const held = codex({ 'snippets/nym/manifest.json': manifest('a'.repeat(40)) });
    await expect(publish({ ...options, target: held.target, api: passing('behind') })).rejects.toThrow('not an ancestor');
    expect(heads(held.origin)).toEqual(['refs/heads/main']);
    expect(git(held.origin, 'log', '-1', '--format=%s', 'main')).toBe('seed');

    const same = codex({ 'snippets/nym/manifest.json': manifest(NEW) });
    await expect(publish({ ...options, target: same.target, api: passing() })).resolves.toContain('already holds');
    expect(heads(same.origin)).toEqual(['refs/heads/main']);
  });

  it('publishes over an older commit that the compare API puts behind the new one', async () => {
    const OLD = 'a'.repeat(40);
    const { origin, target } = codex({ 'snippets/nym/manifest.json': manifest(OLD) });
    const routes: string[] = [];
    const api: Api = async (route) => (routes.push(route), passing()(route));
    await expect(publish({ ...options, target, api })).resolves.toContain(`nym ${NEW}`);
    expect(routes[0]).toBe(`repos/nymtech/nym/compare/${OLD}...${NEW}?per_page=1`);
    expect(git(origin, 'log', '-1', '--format=%s', 'main')).toBe(`nym ${NEW}`);
  });

  it('pushes nothing when the push writes outside the owned paths, or the manifest is not this repository\'s', async () => {
    const outside = codex();
    write(outside.target, 'README.md', 'changed\n');
    await expect(publish({ ...options, target: outside.target, api: passing() })).rejects.toThrow('README.md');
    expect(heads(outside.origin)).toEqual(['refs/heads/main']);

    const wrong = codex();
    write(wrong.target, 'snippets/nym/manifest.json', JSON.stringify({ repo: 'nym', github: 'https://github.com/nymtech/nym' }));
    await expect(publish({ ...options, target: wrong.target, api: passing() })).rejects.toThrow('"commit"');
    expect(heads(wrong.origin)).toEqual(['refs/heads/main']);
  });

  it('deletes the push branch and leaves main when a check fails', async () => {
    const { origin, target } = codex();
    const failing = actions([job(1, 'archive', 'success'), job(2, 'archive', 'failure'), job(3, 'owned-paths', 'success')]);
    await expect(publish({ ...options, target, api: failing })).rejects.toThrow('archive failure');
    expect(heads(origin)).toEqual(['refs/heads/main']);
    expect(git(origin, 'log', '-1', '--format=%s', 'main')).toBe('seed');
  });

  it('puts the change on a main that moved while the checks ran, and checks it again', async () => {
    const { origin, target } = codex();
    const other = tmp();
    execFileSync('git', ['clone', '-q', `file://${origin}`, other]);
    const checked: string[] = [];
    const api: Api = async (route) => {
      if (!checked.length) {
        write(other, 'snippets/nym-vpn-client/manifest.json', '{}');
        git(other, 'add', '.');
        git(other, 'commit', '-q', '-m', 'vpn');
        git(other, 'push', '-q', 'origin', 'main');
      }
      checked.push(route);
      return passing()(route);
    };
    await expect(publish({ ...options, target, api })).resolves.toContain(`nym ${NEW}`);
    const runs = checked.filter((r) => r.includes('head_sha='));
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain(`head_sha=${git(origin, 'rev-parse', 'main')}&event=push`);
    expect(git(origin, 'log', '--format=%s', 'main').split('\n')).toEqual([`nym ${NEW}`, 'vpn', 'seed']);
    expect(heads(origin)).toEqual(['refs/heads/main']);
  });

  it('waits for both jobs in the workflow runs of the commit', async () => {
    const { origin, target } = codex();
    const partial = actions([job(1, 'archive', 'success'), job(2, 'other', 'success')]);
    await expect(publish({ ...options, target, api: partial, timeoutMs: 20 })).rejects.toThrow('did not complete');
    expect(heads(origin)).toEqual(['refs/heads/main']);
    expect(git(origin, 'log', '-1', '--format=%s', 'main')).toBe('seed');
  });
});
