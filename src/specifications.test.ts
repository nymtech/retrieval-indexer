import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LEAVES, checkCodexSpecifications, checkSpecifications, initSpecifications, leafOf, stubReadme, writeSpecifications } from './specifications.js';
import { main } from './openspec-cli.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'specifications-'));
  dirs.push(dir);
  return dir;
};

/** A valid tree: every leaf a stub, and a hub README. */
function tree(dir = tmp()): string {
  initSpecifications(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Nym: Specifications\n\nThe hub.\n');
  return dir;
}

/** Replaces the stub of `leaf` with `files`. */
function fill(dir: string, leaf: string, files: Record<string, string>): void {
  fs.rmSync(path.join(dir, leaf, 'README.md'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, leaf, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, leaf, name), text);
  }
}

const check = (dir: string, repo = 'nym') => checkSpecifications({ dir, repo, label: 'docs/specs' });

describe('the tree', () => {
  it('has 30 leaves, and init writes a stub in each that passes the check', () => {
    expect(LEAVES).toHaveLength(30);
    const dir = tree();
    expect(fs.readFileSync(path.join(dir, 'intent/five-ws/why/README.md'), 'utf-8')).toBe(stubReadme(LEAVES[5]));
    expect(check(dir)).toMatchObject({ errors: [], warnings: [] });
    expect(check(dir).pages).toHaveLength(31);
    expect(initSpecifications(dir)).toEqual([]);
  });

  it('finds the leaf of an id below its leaf directory, and none for an id outside the tree', () => {
    expect(leafOf('nym-vpn-client/behaviour/components/tunnel/README')).toBe('behaviour/components');
    expect(leafOf('nym/intent/five-ws/why/why')).toBe('intent/five-ws/why');
    expect(leafOf('nym/behaviour/components-extra/x')).toBeUndefined();
    expect(leafOf('nym/openspec/NYM-REQ-00042')).toBeUndefined();
  });

  it('fails on a missing hub, a missing or empty leaf, an unknown directory, and a file in a part or a group', () => {
    const dir = tree();
    fs.rmSync(path.join(dir, 'README.md'));
    fs.rmSync(path.join(dir, 'intent/five-ws/who'), { recursive: true });
    fs.rmSync(path.join(dir, 'behaviour/flows/README.md'));
    fs.mkdirSync(path.join(dir, 'behaviour/extras'));
    fs.writeFileSync(path.join(dir, 'intent/five-ws/notes.md'), '# Notes\n');
    fs.writeFileSync(path.join(dir, 'structure/notes.md'), '# Notes\n');
    expect(check(dir).errors.map((e) => e.split(':')[0]).sort()).toEqual(
      ['docs/specs/README.md', 'docs/specs/behaviour/extras/', 'docs/specs/behaviour/flows/', 'docs/specs/intent/five-ws/notes.md', 'docs/specs/intent/five-ws/who/', 'docs/specs/structure/notes.md'].sort(),
    );
  });

  it('names the page of a link target that is not a valid URI', () => {
    const dir = tree();
    fill(dir, 'behaviour/flows', { 'connect.md': '# Connect\n\n![full](100%.png)\n' });
    expect(check(dir).errors).toEqual(['docs/specs/behaviour/flows/connect.md: the link target 100%.png is not a valid URI; encode "%" as %25']);
  });

  it('allows pages below a leaf, and fails on a stub beside a page', () => {
    const dir = tree();
    fill(dir, 'behaviour/components', { 'README.md': '# Components\n', 'tunnel/README.md': '# Tunnel\n' });
    expect(check(dir).errors).toEqual([]);
    expect(check(dir).pages.find((p) => p.file === 'behaviour/components/tunnel/README.md')).toMatchObject({ id: 'nym/behaviour/components/tunnel/README', leaf: 'behaviour/components' });
    fs.writeFileSync(path.join(dir, 'behaviour/flows/connect.md'), '# Connect\n');
    expect(check(dir).errors).toEqual(['docs/specs/behaviour/flows/README.md: the stub README of a leaf that has pages; remove the stub']);
  });

  it('accepts a native file with a sibling page and a linked image, and fails on the others', () => {
    const dir = tree();
    fill(dir, 'structure/interfaces/definitions', {
      'README.md': '# Definitions\n\n![map](img/map.png)\n',
      'api.yaml': 'openapi: 3.1.0\n',
      'api.md': '# API\n',
      'img/map.png': 'png',
      'shot.png': 'png',
      'shot.md': '# Screenshot\n',
      'stray.svg': 'svg',
      'orphan.proto': 'syntax = "proto3";\n',
      'notes.txt': 'x',
    });
    expect(check(dir).errors.map((e) => e.split(':')[0]).sort()).toEqual([
      'docs/specs/structure/interfaces/definitions/notes.txt',
      'docs/specs/structure/interfaces/definitions/orphan.proto',
      'docs/specs/structure/interfaces/definitions/stray.svg',
    ]);
  });
});

describe('frontmatter', () => {
  const page = (front: string) => {
    const dir = tree();
    fill(dir, 'behaviour/flows', { 'connect.md': `---\n${front}\n---\n\n# Connect\n` });
    return check(dir);
  };

  it('reads master and refs', () => {
    const r = page('master: nym-vpn-client/behaviour/flows/connect\nrefs:\n  - id: nym/openspec/NYM-REQ-00042\n    rel: cites');
    expect(r.errors).toEqual([]);
    expect(r.pages.find((p) => p.file === 'behaviour/flows/connect.md')).toMatchObject({ master: 'nym-vpn-client/behaviour/flows/connect', refs: [{ id: 'nym/openspec/NYM-REQ-00042', rel: 'cites' }] });
  });

  it('fails on another field, a master in the same producer, an unknown rel, and a malformed entry', () => {
    expect(page('title: Connect').errors).toEqual(['docs/specs/behaviour/flows/connect.md: frontmatter field "title"; only "master" and "refs" are allowed']);
    expect(page('master: nym/behaviour/flows/other').errors[0]).toMatch(/the master is in another producer/);
    expect(page('refs:\n  - id: nym/x/y\n    rel: implements').errors[0]).toMatch(/"rel" "implements" is not one of/);
    expect(page('refs:\n  - nym/x/y').errors[0]).toMatch(/refs entry 1 must be \{ id, rel \}/);
    expect(page('refs: nym/x/y').errors[0]).toMatch(/"refs" must be a list/);
    expect(page('master: [').errors[0]).toMatch(/the frontmatter is not YAML/);
  });

  it('warns on a missing target in its own tree only, and on a master in another section', () => {
    const r = page('master: nym-vpn-client/behaviour/components/x/README\nrefs:\n  - id: nym/behaviour/flows/gone\n    rel: relates-to\n  - id: nym/openspec/NYM-REQ-00042\n    rel: cites\n  - id: nym-vpn-client/intent/overview/vpn\n    rel: realises');
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([
      'docs/specs/behaviour/flows/connect.md: "master" nym-vpn-client/behaviour/components/x/README is in section behaviour/components, this page in behaviour/flows',
      'docs/specs/behaviour/flows/connect.md: refs target nym/behaviour/flows/gone is not in codex yet',
    ]);
  });
});

describe('writeSpecifications and checkCodexSpecifications', () => {
  const owners = (codex: string, paths: string[]) => {
    fs.mkdirSync(path.join(codex, '.github'), { recursive: true });
    fs.writeFileSync(path.join(codex, '.github', 'snippet-owners.json'), JSON.stringify(paths.map((p) => ({ path: p, owner: p.split('/')[1], visibility: 'public' }))));
  };

  it('replaces specifications/<repo>/ in full, and refuses a tree with errors', () => {
    const codex = tmp();
    fs.mkdirSync(path.join(codex, 'specifications', 'nym', 'old'), { recursive: true });
    const dir = tree();
    expect(writeSpecifications({ repo: 'nym', dir, target: codex })).toEqual({ pages: 31, warnings: [] });
    expect(fs.existsSync(path.join(codex, 'specifications', 'nym', 'old'))).toBe(false);
    expect(fs.existsSync(path.join(codex, 'specifications', 'nym', 'behaviour', 'flows', 'README.md'))).toBe(true);
    fs.rmSync(path.join(dir, 'README.md'));
    expect(() => writeSpecifications({ repo: 'nym', dir, target: codex })).toThrow(/docs\/specs\/README.md: missing/);
    expect(fs.existsSync(path.join(codex, 'specifications', 'nym', 'README.md'))).toBe(true);
  });

  it('checks only the trees of the owners file, resolves targets across codex, and fails on an id that is also a record', () => {
    const codex = tmp();
    owners(codex, ['specifications/nym/', 'specifications/nym-vpn-client/', 'records/nym/']);
    fs.mkdirSync(path.join(codex, 'specifications', 'nym-network'), { recursive: true });
    fs.writeFileSync(path.join(codex, 'specifications', 'nym-network', 'x.mdx'), 'codex-owned');
    writeSpecifications({ repo: 'nym', dir: tree(), target: codex });
    const vpn = tree();
    fill(vpn, 'behaviour/flows', { 'connect.md': '---\nmaster: nym/behaviour/flows/README\nrefs:\n  - id: nym/openspec/NYM-REQ-00042\n    rel: cites\n  - id: nym/openspec/NYM-REQ-00043\n    rel: cites\n---\n\n# Connect\n' });
    writeSpecifications({ repo: 'nym-vpn-client', dir: vpn, target: codex });
    fs.mkdirSync(path.join(codex, 'records', 'nym'), { recursive: true });
    fs.writeFileSync(path.join(codex, 'records', 'nym', 'openspec.jsonl'), `${JSON.stringify({ id: 'nym/openspec/NYM-REQ-00042' })}\n`);
    expect(checkCodexSpecifications(codex)).toEqual({
      repos: ['nym', 'nym-vpn-client'],
      errors: [],
      warnings: ['specifications/nym-vpn-client/behaviour/flows/connect.md: refs target nym/openspec/NYM-REQ-00043 is not in codex yet'],
    });
    fs.appendFileSync(path.join(codex, 'records', 'nym', 'openspec.jsonl'), `${JSON.stringify({ id: 'nym/behaviour/flows/README' })}\n`);
    expect(checkCodexSpecifications(codex).errors).toEqual(['specifications/nym/behaviour/flows/README.md: id nym/behaviour/flows/README is also a record of records/nym/openspec.jsonl']);
  });
});

describe('retrieval-openspec with docs/specs', () => {
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });

  it('pushes a producer that has only docs/specs/, checks it, and refuses uncommitted changes to it', async () => {
    const producer = tmp();
    const codex = tmp();
    tree(path.join(producer, 'docs', 'specs'));
    fs.mkdirSync(path.join(producer, '.nym-codex'));
    fs.writeFileSync(path.join(producer, '.nym-codex', 'manifest.json'), JSON.stringify({ repo: 'nym.com', github: 'https://github.com/nymtech/nym.com' }));
    run(producer, 'init', '-q');
    run(producer, 'add', '.');
    run(producer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'specs');
    expect(await main(['specs', 'check', '--repo', 'nym.com', '--root', producer])).toBe(0);
    expect(await main(['push', '--target', codex, '--manifest', '.nym-codex/manifest.json', '--root', producer])).toBe(0);
    expect(fs.existsSync(path.join(codex, 'specifications', 'nym.com', 'intent', 'overview', 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(codex, 'openspec'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(codex, 'snippets', 'nym.com', 'manifest.json'), 'utf-8')).commit).toMatch(/^[0-9a-f]{40}$/);

    fs.writeFileSync(path.join(producer, 'docs', 'specs', 'intent', 'overview', 'nym.md'), '# What is Nym?\n');
    expect(await main(['push', '--target', codex, '--manifest', '.nym-codex/manifest.json', '--root', producer])).toBe(1);
    fs.mkdirSync(path.join(producer, 'docs', 'specs', 'intent', 'extra'));
    expect(await main(['specs', 'check', '--repo', 'nym.com', '--root', producer])).toBe(1);
  });

  it('removes the codex paths of a source that the producer does not have', async () => {
    const producer = tmp();
    const codex = tmp();
    fs.mkdirSync(path.join(producer, 'openspec', 'specs', 'x'), { recursive: true });
    fs.writeFileSync(path.join(producer, 'openspec', 'specs', 'x', 'spec.md'), '## Requirements\n\n### Requirement: NYM-REQ-00001 — A thing\n\nIt MUST hold.\n');
    fs.writeFileSync(path.join(producer, 'manifest.json'), JSON.stringify({ repo: 'nym', github: 'https://github.com/nymtech/nym' }));
    run(producer, 'init', '-q');
    run(producer, 'add', '.');
    run(producer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'm');
    fs.mkdirSync(path.join(codex, 'specifications', 'nym', 'intent'), { recursive: true });
    expect(await main(['push', '--target', codex, '--manifest', 'manifest.json', '--root', producer])).toBe(0);
    expect(fs.existsSync(path.join(codex, 'specifications', 'nym'))).toBe(false);
    expect(fs.existsSync(path.join(codex, 'records', 'nym', 'openspec.jsonl'))).toBe(true);

    run(producer, 'rm', '-rq', 'openspec');
    tree(path.join(producer, 'docs', 'specs'));
    run(producer, 'add', '.');
    run(producer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'm');
    expect(await main(['push', '--target', codex, '--manifest', 'manifest.json', '--root', producer])).toBe(0);
    expect(fs.existsSync(path.join(codex, 'openspec', 'nym', 'specs'))).toBe(false);
    expect(fs.existsSync(path.join(codex, 'records', 'nym'))).toBe(false);
    expect(fs.existsSync(path.join(codex, 'specifications', 'nym', 'README.md'))).toBe(true);
  });

  it('refuses a producer with neither source', async () => {
    const producer = tmp();
    fs.writeFileSync(path.join(producer, 'manifest.json'), JSON.stringify({ repo: 'x', github: 'https://github.com/o/x' }));
    run(producer, 'init', '-q');
    run(producer, 'add', '.');
    run(producer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'm');
    expect(await main(['push', '--target', tmp(), '--manifest', 'manifest.json', '--root', producer])).toBe(1);
  });
});
