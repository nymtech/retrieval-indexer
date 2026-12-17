/**
 * Publish a producer's push to codex.
 *
 * The producer first writes its paths into a checkout of codex `main` (its own
 * push script, or `retrieval-openspec push`). `publish` then commits those
 * paths, pushes the commit as `push/<repo>/<commit>`, waits for the codex checks
 * on it, and fast-forwards `main` to it. So `main` gets exactly the commit that
 * the checks passed. It opens no pull request, and deletes the branch at the
 * end, whether the publish passed or failed.
 *
 * It pushes nothing when `<repo>` is not on the public list in codex, or when
 * codex `main` holds a commit of `<repo>` that is not an ancestor of the new one.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The codex jobs that must pass on a push commit. A ruleset on codex `main` requires check runs with the same names from GitHub Actions. */
export const CODEX_CHECKS = ['archive', 'owned-paths'];

/** GET on the GitHub REST API: the route without the host, for example `repos/o/r/actions/runs/<id>/jobs`. */
export type Api = (route: string) => Promise<unknown>;

export function githubApi(token: string): Api {
  return async (route) => {
    const res = await fetch(`https://api.github.com/${route}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`GET ${route}: ${res.status} ${await res.text()}`);
    return res.json();
  };
}

export interface PublishOptions {
  /** A checkout of codex `main`, with the producer's paths written in its working tree. */
  target: string;
  /** The producer's name in codex, for example `nym`. */
  repo: string;
  /** codex as `owner/name`, for the workflow runs. */
  codex: string;
  api: Api;
  /** Authenticates the git pushes to `origin` over HTTPS. The checkout itself keeps no credential. */
  token?: string;
  pollMs?: number;
  timeoutMs?: number;
  /** How many times to put the commit on a `main` that moved before giving up. */
  attempts?: number;
}

interface Owner {
  path: string;
  owner: string;
  visibility: string;
}

interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

const COMMIT = /^[0-9a-f]{40}$/;

/** Returns what it did, for the log. Throws when it stops or fails. */
export async function publish(o: PublishOptions): Promise<string> {
  // The token goes to git in the environment, not in argv or the checkout's config.
  const env = o.token
    ? { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${o.token}`).toString('base64')}` }
    : process.env;
  const git = (...args: string[]): string => execFileSync('git', ['-C', o.target, ...args], { encoding: 'utf-8', env }).trim();
  const show = (rev: string, file: string): string | null => {
    try {
      return git('show', `${rev}:${file}`);
    } catch {
      return null;
    }
  };
  const isAncestor = (a: string, b: string): boolean => {
    try {
      git('merge-base', '--is-ancestor', a, b);
      return true;
    } catch {
      return false;
    }
  };
  // D11: a repository that is not on the public list pushes nothing, not even a branch.
  const ownedPaths = (rev: string): string[] => {
    const owners = JSON.parse(show(rev, '.github/snippet-owners.json') ?? '[]') as Owner[];
    const paths = owners.filter((e) => e.owner === o.repo && e.visibility === 'public').map((e) => e.path);
    if (!paths.length) throw new Error(`${o.repo} is not on the public list in .github/snippet-owners.json of codex main; nothing pushed`);
    return paths;
  };

  const paths = ownedPaths('HEAD');
  const manifestFile = `snippets/${o.repo}/manifest.json`;
  const manifest = JSON.parse(fs.readFileSync(path.join(o.target, manifestFile), 'utf-8')) as { repo?: unknown; github?: unknown; commit?: unknown };
  const producer = typeof manifest.github === 'string' ? /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(manifest.github)?.[1] : undefined;
  if (manifest.repo !== o.repo || typeof manifest.commit !== 'string' || !COMMIT.test(manifest.commit) || !producer) {
    throw new Error(`${manifestFile} needs "repo": "${o.repo}", "github" as https://github.com/<owner>/<name> and the full "commit"; nothing pushed`);
  }
  const commit = manifest.commit;
  const previous = show('HEAD', manifestFile);
  if (previous) {
    const held = (JSON.parse(previous) as { commit?: unknown }).commit;
    if (typeof held !== 'string' || !COMMIT.test(held)) throw new Error(`${manifestFile} on codex main has no full commit; nothing pushed`);
    if (held === commit) return `codex main already holds ${o.repo} ${commit}; nothing pushed`;
    // The content of an older commit must not replace the content of a newer one.
    const { status } = (await o.api(`repos/${producer}/compare/${held}...${commit}?per_page=1`)) as { status: string };
    if (status !== 'ahead') throw new Error(`codex main holds ${o.repo} ${held}, which is not an ancestor of ${commit} (${status}); nothing pushed`);
  }

  git('add', '-A');
  const outside = git('diff', '--cached', '--name-only').split('\n').filter((f) => f && !paths.some((p) => f.startsWith(p)));
  if (outside.length) throw new Error(`the push changed paths that ${o.repo} does not own; nothing pushed:\n${outside.join('\n')}`);
  git('commit', '-q', '-m', `${o.repo} ${commit}`);
  const change = git('rev-parse', 'HEAD');
  const branch = `push/${o.repo}/${commit}`;
  const attempts = o.attempts ?? 3;
  let sha = change;
  try {
    for (let attempt = 1; ; attempt++) {
      // --force: a retry or a rerun of the job reuses the branch name.
      git('push', '-q', '--force', 'origin', `${sha}:refs/heads/${branch}`);
      await waitForChecks(o, sha);
      try {
        git('push', '-q', 'origin', `${sha}:refs/heads/main`);
        return `codex main is ${sha}: ${o.repo} ${commit}`;
      } catch (e) {
        git('fetch', '-q', 'origin', 'main');
        const main = git('rev-parse', 'FETCH_HEAD');
        // The push reached the server, and only the reply was lost.
        if (main === sha) return `codex main is ${sha}: ${o.repo} ${commit}`;
        // When main is still an ancestor, the push was refused for another reason, for example the ruleset.
        if (isAncestor(main, sha) || attempt >= attempts) throw e;
        ownedPaths(main);
        // main moved. Only this producer changes its paths, so its change applies to the new main with no conflict.
        git('checkout', '-q', '--detach', main);
        git('cherry-pick', change);
        sha = git('rev-parse', 'HEAD');
      }
    }
  } finally {
    try {
      git('push', '-q', 'origin', '--delete', branch);
    } catch (e) {
      console.error(`could not delete ${branch}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/**
 * Waits for the codex jobs through the Actions API. A fine-grained token cannot
 * read check runs, and reads workflow runs with Actions read. Only GitHub
 * Actions creates workflow runs, so a credential that can write check runs
 * cannot pass its own commit here.
 */
async function waitForChecks(o: PublishOptions, sha: string): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 8 * 60_000;
  const deadline = Date.now() + timeoutMs;
  let errors = 0;
  for (;;) {
    let jobs: Job[] = [];
    try {
      const { workflow_runs: runs } = (await o.api(`repos/${o.codex}/actions/runs?head_sha=${sha}&event=push&per_page=100`)) as { workflow_runs: { id: number }[] };
      const found: Job[] = [];
      // The jobs of each run's latest attempt: a rerun replaces them.
      for (const run of runs) found.push(...((await o.api(`repos/${o.codex}/actions/runs/${run.id}/jobs?per_page=100`)) as { jobs: Job[] }).jobs);
      jobs = found;
      errors = 0;
    } catch (e) {
      // One failed request does not end the wait. Three in a row do.
      if (++errors >= 3) throw e;
    }
    const latest = CODEX_CHECKS.map((name) => jobs.filter((j) => j.name === name).sort((a, b) => b.id - a.id)[0]);
    const failed = latest.filter((j) => j?.status === 'completed' && j.conclusion !== 'success');
    if (failed.length) throw new Error(`codex checks failed on ${sha}: ${failed.map((j) => `${j?.name} ${j?.conclusion}`).join(', ')}`);
    if (latest.every((j) => j?.status === 'completed')) return;
    if (Date.now() > deadline) throw new Error(`codex checks on ${sha} did not complete in ${timeoutMs / 1000} s`);
    await sleep(o.pollMs ?? 10_000);
  }
}
