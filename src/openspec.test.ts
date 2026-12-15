import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRequirements, checkOpenspec, recordsJsonl, requirementBlocks, writeOpenspec } from './openspec.js';
import { main } from './openspec-cli.js';

const SPEC = [
  '# x Specification',
  '',
  '## Requirements',
  '',
  '### Requirement: NYM-REQ-00002 — A thing SHALL work',
  '',
  'It MUST be fast.',
  '',
  '```md',
  '### Requirement: inside a fence',
  '```',
  '',
  '#### Scenario: Fast',
  '- **WHEN** x',
  '- **THEN** y',
  '',
  '### Requirement: NYM-REQ-00001 — A second thing',
  '',
  'It SHOULD be small.',
  '',
  '## Technical Notes',
  '',
  'not a requirement',
  '',
].join('\n');

const one = (heading: string) => `## Requirements\n\n### Requirement: ${heading}\n\nIt MUST hold.\n`;

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openspec-'));
  dirs.push(dir);
  return dir;
};

function specsWith(specs: Record<string, string>, dir = tmp()): string {
  for (const [name, text] of Object.entries(specs)) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'spec.md'), text);
  }
  return dir;
}

describe('requirementBlocks', () => {
  it('cuts one block for each requirement, keeps its scenarios, skips fenced headings, and stops at the next ## heading', () => {
    const { blocks, errors } = requirementBlocks(SPEC);
    expect(errors).toEqual([]);
    expect(blocks.map((b) => [b.title, b.line])).toEqual([
      ['NYM-REQ-00002 — A thing SHALL work', 5],
      ['NYM-REQ-00001 — A second thing', 17],
    ]);
    expect(blocks[0].body).toContain('#### Scenario: Fast');
    expect(blocks[0].body).toContain('### Requirement: inside a fence');
    expect(blocks[1].body).not.toContain('not a requirement');
  });

  it('reads CRLF text as LF text', () => {
    expect(requirementBlocks(SPEC.replace(/\n/g, '\r\n'))).toEqual(requirementBlocks(SPEC));
  });

  it('reports a fence that never closes, and a heading with no space after the colon', () => {
    const { blocks, errors } = requirementBlocks('### Requirement:NYM-REQ-00001 — A\n\n```\n### Requirement: NYM-REQ-00002 — hidden\n');
    expect(blocks.map((b) => b.title)).toEqual(['NYM-REQ-00001 — A']);
    expect(errors).toEqual(['line 1: put a space after "### Requirement:"', 'line 3: this code fence never closes, so no requirement after it is read']);
  });

  it('reports a heading that names a requirement but is not in the form "### Requirement: "', () => {
    const { errors } = requirementBlocks('### Requirement: NYM-REQ-00001 — A\n\n### Requirement NYM-REQ-00002 — B\n\n###Requirement: NYM-REQ-00003 — C\n\n## requirement: D\n\n## Requirements\n');
    expect(errors).toEqual([3, 5, 7].map((n) => `line ${n}: a requirement heading starts with "### Requirement: "`));
  });
});

describe('buildRequirements', () => {
  it('keys each record by its number, strips the number from the title, and reads the enforced list', () => {
    const { records, errors } = buildRequirements({ repo: 'nym', specsDir: specsWith({ x: SPEC }), enforced: ['nym/openspec/NYM-REQ-00002'] });
    expect(errors).toEqual([]);
    expect(records.map((r) => [r.id, r.title, r.path, r.meta])).toEqual([
      ['nym/openspec/NYM-REQ-00001', 'A second thing', 'openspec/specs/x/spec.md', { spec: 'x', number: 'NYM-REQ-00001', level: 'SHOULD', status: 'approved' }],
      ['nym/openspec/NYM-REQ-00002', 'A thing SHALL work', 'openspec/specs/x/spec.md', { spec: 'x', number: 'NYM-REQ-00002', level: 'MUST', status: 'enforced' }],
    ]);
  });

  it('accepts a prefix of more than one part', () => {
    const { records } = buildRequirements({ repo: 'nym-vpn-client', specsDir: specsWith({ y: one('NYM-VPN-REQ-00007 — Y') }) });
    expect(records.map((r) => r.id)).toEqual(['nym-vpn-client/openspec/NYM-VPN-REQ-00007']);
  });

  it('reports each fault with the repo and the spec path', () => {
    const { records, errors } = buildRequirements({
      repo: 'nym',
      specsDir: specsWith({
        a: SPEC,
        b: `${one('NYM-REQ-00001 — Again')}\n### Requirement: No number SHALL fail\n\n### Requirement: NYM-REQ-00003 – en dash\n\n### Requirement: NYM-REQ-00004-REQ-00005 — chained\n`,
        c: '# no requirements\n',
      }),
      enforced: ['nym/openspec/x/old-slug'],
    });
    expect(records).toHaveLength(2);
    expect(errors).toEqual([
      'nym openspec/specs/b/spec.md:3: NYM-REQ-00001 is also on nym openspec/specs/a/spec.md:17',
      'nym openspec/specs/b/spec.md:7: requirement "No number SHALL fail" has no number; run the producer\'s id tool to give it one',
      'nym openspec/specs/b/spec.md:9: requirement "NYM-REQ-00003 – en dash" needs "<PREFIX>-REQ-NNNNN — <title>": a 5-digit number, then a space, an em dash and a space',
      'nym openspec/specs/b/spec.md:11: requirement "NYM-REQ-00004-REQ-00005 — chained" needs "<PREFIX>-REQ-NNNNN — <title>": a 5-digit number, then a space, an em dash and a space',
      'nym openspec/specs/c/spec.md: needs a "## Requirements" section with at least one "### Requirement:" block',
      'nym: the enforced id nym/openspec/x/old-slug names no requirement',
    ]);
  });

  it('reports a missing specs folder', () => {
    const missing = path.join(tmp(), 'specs');
    expect(buildRequirements({ repo: 'nym', specsDir: missing })).toEqual({ records: [], errors: [`nym: no specs folder at ${missing}`] });
  });

  it('reports a specs folder with no spec', () => {
    const empty = tmp();
    expect(buildRequirements({ repo: 'nym', specsDir: empty }).errors).toEqual([`nym: no <spec>/spec.md under ${empty}`]);
  });
});

describe('writeOpenspec and checkOpenspec', () => {
  it('writes the specs and the records, and the check passes on them', () => {
    const codex = tmp();
    fs.mkdirSync(path.join(codex, 'openspec', 'nym', 'specs', 'gone'), { recursive: true });
    const out = writeOpenspec({ repo: 'nym', specsDir: specsWith({ x: SPEC }), target: codex });
    expect(out).toEqual({ specs: 1, records: 2 });
    expect(fs.readdirSync(path.join(codex, 'openspec', 'nym', 'specs'))).toEqual(['x']);
    expect(fs.readFileSync(path.join(codex, 'records', 'nym', 'openspec.jsonl'), 'utf-8').split('\n')).toHaveLength(3);
    expect(checkOpenspec(codex)).toEqual({ repos: ['nym'], errors: [] });
  });

  it('fails on a root that is not a folder, and checks nothing in a codex with no specs', () => {
    const missing = path.join(tmp(), 'missing');
    expect(checkOpenspec(missing)).toEqual({ repos: [], errors: [`${missing} is not a folder`] });
    expect(checkOpenspec(tmp())).toEqual({ repos: [], errors: [] });
  });

  it('refuses to write specs that have errors, and changes nothing', () => {
    const codex = tmp();
    expect(() => writeOpenspec({ repo: 'nym', specsDir: specsWith({ x: one('No number') }), target: codex })).toThrow('has no number');
    expect(fs.readdirSync(codex)).toEqual([]);
  });

  it('fails on records that differ, on missing records, and on records with no specs', () => {
    const codex = tmp();
    writeOpenspec({ repo: 'nym', specsDir: specsWith({ x: SPEC }), target: codex });
    fs.writeFileSync(path.join(codex, 'openspec', 'nym', 'specs', 'x', 'spec.md'), SPEC.replace('It SHOULD be small.', 'It SHOULD be tiny.'));
    specsWith({ y: one('NYM-VPN-REQ-00001 — Y') }, path.join(codex, 'openspec', 'nym-vpn-client', 'specs'));
    fs.mkdirSync(path.join(codex, 'records', 'gone'), { recursive: true });
    expect(checkOpenspec(codex).errors).toEqual([
      'records/gone/: there is no openspec/gone/specs/',
      'records/nym/openspec.jsonl differs from the records of openspec/nym/specs/ (ids that differ: 1; first: nym/openspec/NYM-REQ-00001); push nym again',
      'records/nym-vpn-client/openspec.jsonl is missing; the push of nym-vpn-client writes it',
    ]);
  });

  it('takes the enforced list from the codex manifest', () => {
    const codex = tmp();
    writeOpenspec({ repo: 'nym', specsDir: specsWith({ x: SPEC }), target: codex });
    fs.mkdirSync(path.join(codex, 'snippets', 'nym'), { recursive: true });
    fs.writeFileSync(path.join(codex, 'snippets', 'nym', 'manifest.json'), JSON.stringify({ enforced: ['nym/openspec/NYM-REQ-00001'] }));
    expect(checkOpenspec(codex).errors[0]).toContain('differs');
  });

  it('writes the authored edges as refs, and the check compares every field but refs', () => {
    const codex = tmp();
    const specsDir = specsWith({ x: SPEC });
    const refs = new Map([['nym/openspec/NYM-REQ-00001', [{ id: 'nym/threat-model/property/P1', rel: 'realises' }]]]);
    writeOpenspec({ repo: 'nym', specsDir, target: codex, refs });
    const file = path.join(codex, 'records', 'nym', 'openspec.jsonl');
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.map((r) => r.refs)).toEqual([[{ id: 'nym/threat-model/property/P1', rel: 'realises' }], []]);
    expect(checkOpenspec(codex).errors).toEqual([]);
    fs.writeFileSync(file, `${[...lines].reverse().map((r) => JSON.stringify(r)).join('\n')}\n`);
    expect(checkOpenspec(codex).errors).toEqual(['records/nym/openspec.jsonl is not sorted by id, one record on each line; push nym again']);
    fs.writeFileSync(file, `${lines.map((r) => JSON.stringify(r)).join('\n')}\n${JSON.stringify(lines[1])}\n`);
    expect(checkOpenspec(codex).errors).toEqual(['records/nym/openspec.jsonl is not sorted by id, one record on each line; push nym again']);
    for (const line of ['null', JSON.stringify({ ...lines[0], refs: undefined }), JSON.stringify({ ...lines[0], refs: [{ id: 'nym/a' }] })]) {
      fs.writeFileSync(file, `${line}\n${JSON.stringify(lines[1])}\n`);
      expect(checkOpenspec(codex).errors).toEqual(['records/nym/openspec.jsonl: record 1 is not an object with a "refs" list of { id, rel }; push nym again']);
    }
    expect(() => writeOpenspec({ repo: 'nym', specsDir, target: codex, refs: new Map([['nym/openspec/NYM-REQ-09999', []]]) })).toThrow('an edge starts at nym/openspec/NYM-REQ-09999');
  });

  it('serialises one record on each line with a final newline', () => {
    expect(recordsJsonl([])).toBe('');
  });
});

describe('retrieval-openspec', () => {
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });

  it('pushes a committed producer into codex, writes the manifest, and the check passes', async () => {
    const producer = tmp();
    const codex = tmp();
    specsWith({ x: SPEC }, path.join(producer, 'openspec', 'specs'));
    fs.mkdirSync(path.join(producer, '.nym-codex'));
    fs.writeFileSync(path.join(producer, '.nym-codex', 'manifest.json'), JSON.stringify({ repo: 'nym', github: 'https://github.com/nymtech/nym', enforced: [] }));
    run(producer, 'init', '-q');
    run(producer, 'add', '.');
    run(producer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'specs');
    expect(await main(['push', '--target', codex, '--manifest', '.nym-codex/manifest.json', '--root', producer])).toBe(0);
    const manifest = JSON.parse(fs.readFileSync(path.join(codex, 'snippets', 'nym', 'manifest.json'), 'utf-8'));
    expect(manifest).toMatchObject({ repo: 'nym', github: 'https://github.com/nymtech/nym', enforced: [] });
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await main(['check', '--root', codex])).toBe(0);

    fs.appendFileSync(path.join(producer, 'openspec', 'specs', 'x', 'spec.md'), '\nedited\n');
    expect(await main(['push', '--target', codex, '--manifest', '.nym-codex/manifest.json', '--root', producer])).toBe(1);
    run(producer, 'checkout', '--', '.');
    fs.writeFileSync(path.join(producer, 'manifest.json'), JSON.stringify({ repo: 'nym', github: 'nymtech/nym' }));
    run(producer, 'add', '.');
    run(producer, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'manifest');
    expect(await main(['push', '--target', codex, '--manifest', 'manifest.json', '--root', producer])).toBe(1);
  });
});
