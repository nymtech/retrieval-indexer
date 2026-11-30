import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from './checks-cli.js';

afterEach(() => vi.restoreAllMocks());

describe('retrieval-mcp-check', () => {
  it('reports a probe file that does not load as a failed check, and runs the other files', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'probes-'));
    const good = path.join(dir, 'good.json');
    const bad = path.join(dir, 'bad.json');
    writeFileSync(good, JSON.stringify({ version: 1, name: 'good', probes: [{ label: 'a probe of the good file', tool: 't', isError: false }] }));
    writeFileSync(bad, JSON.stringify({ version: 1, name: 'bad', probes: [] }));
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // A refused connection: the probes fail, but they run.
    const code = await main(['http://127.0.0.1:1/mcp', bad, good]);
    const text = out.join('\n');
    expect(code).toBe(1);
    expect(text).toContain('load the probe file');
    expect(text).toContain('"probes" must be a non-empty list');
    expect(text).toContain('a probe of the good file');
  });
});
