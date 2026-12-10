import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeAgyPath, parseAgyTranscript, parseWorkspaceUris, readBrainMarkdown, scanAgyDir } from './read';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'habblaud-agy-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('AGY path normalization', () => {
  it('normalizes Windows, WSL UNC, file:// URIs, and POSIX paths to one room key', () => {
    expect(normalizeAgyPath('\\\\wsl.localhost\\Ubuntu-24.04\\home\\steve\\projects\\odoo\\custom\\Indocasa', true)).toBe(
      '/home/steve/projects/odoo/custom/Indocasa',
    );
    expect(normalizeAgyPath('file://wsl.localhost/Ubuntu-24.04/home/steve/projects/odoo/custom/Indocasa', true)).toBe(
      '/home/steve/projects/odoo/custom/Indocasa',
    );
    expect(normalizeAgyPath('/home/steve/projects/odoo/custom/Indocasa/', true)).toBe(
      '/home/steve/projects/odoo/custom/Indocasa',
    );
    expect(parseWorkspaceUris('["file:///C:/Users/steph"]', true)).toBe('/mnt/c/Users/steph');
  });
});

describe('AGY transcript & brain fallback', () => {
  it('parses transcript.jsonl turns, masks secrets, and summarizes tools', () => {
    const dir = makeTmp();
    const file = join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-10T04:00:00Z',
        content: '<USER_REQUEST>\nCheck password=supersecret123 in Indocasa\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T04:00:05Z',
        model: 'gemini-4-neon',
        input_tokens: 100,
        output_tokens: 50,
        tool_calls: [{ name: 'read_file', args: { Path: '/a' } }],
        response: 'Checked the file safely.',
      }),
    ];
    writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    const parsed = parseAgyTranscript(file, 'agy-win:test');
    expect(parsed.model).toBe('gemini-4-neon');
    expect(parsed.stats.tokensIn).toBe(100);
    expect(parsed.stats.tokensOut).toBe(50);
    expect(parsed.stats.toolCalls).toBe(1);
    expect(parsed.turns).toHaveLength(2);
    expect(parsed.turns[0].text).not.toContain('supersecret123');
    expect(parsed.turns[1].text).toContain('[Tools: read_file]');
  });

  it('falls back to brain markdown when transcript.jsonl is absent', () => {
    const dir = makeTmp();
    const convId = '5ca841df-1e2b-4031-bdd7-4e69d82949b1';
    const brainDir = join(dir, 'brain', convId);
    mkdirSync(brainDir, { recursive: true });
    writeFileSync(join(brainDir, 'task.md'), '# Indocasa Fix\n- Investigate module\n', 'utf8');
    const md = readBrainMarkdown(brainDir);
    expect(md.title).toBe('Indocasa Fix');
    expect(md.text).toContain('Investigate module');

    const scanned = scanAgyDir(dir, { host: 'wsl', now: Date.now(), onWsl: true });
    expect(scanned).toHaveLength(1);
    expect(scanned[0].id).toBe(convId);
    expect(scanned[0].title).toBe('Indocasa Fix');
  });
});
