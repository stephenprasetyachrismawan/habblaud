import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../accounts/service';
import { isMirrorFile } from '../bridge/handoff';
import { IndocasaFeed, isAllowedFeedCwd } from './indocasa';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'habblaud-feed-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('Indocasa feed allow-list and mirroring', () => {
  const ALLOW = ['/home/steve/projects/odoo/custom/Indocasa'];

  it('strictly allows only Indocasa and its subfolders', () => {
    expect(isAllowedFeedCwd('/home/steve/projects/odoo/custom/Indocasa', ALLOW, true)).toBe(true);
    expect(isAllowedFeedCwd('/home/steve/projects/odoo/custom/Indocasa/addons/sale', ALLOW, true)).toBe(true);
    expect(isAllowedFeedCwd('\\\\wsl.localhost\\Ubuntu-24.04\\home\\steve\\projects\\odoo\\custom\\Indocasa', ALLOW, true)).toBe(true);
    expect(isAllowedFeedCwd('/home/steve/projects/odoo/custom/Indocasa-other', ALLOW, true)).toBe(false);
    expect(isAllowedFeedCwd('/home/steve/projects/habblaud-fork', ALLOW, true)).toBe(false);
    expect(isAllowedFeedCwd('C:\\Users\\steph\\cowork-common', ALLOW, true)).toBe(false);
  });

  it('mirrors only Indocasa WSL Claude sessions, masks secrets, skips mirrors, and never writes outside allow-list', () => {
    const root = makeTmp();
    const claudeDir = join(root, '.claude');
    const feedDir = join(root, 'habblaud-feed-Indocasa');
    const indocasaProj = join(claudeDir, 'projects', '-home-steve-projects-odoo-custom-Indocasa');
    const otherProj = join(claudeDir, 'projects', '-home-steve-projects-other');
    mkdirSync(indocasaProj, { recursive: true });
    mkdirSync(otherProj, { recursive: true });

    // Allowed Indocasa session with a secret
    writeFileSync(
      join(indocasaProj, 'sess-indocasa.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          entrypoint: 'cli',
          cwd: '/home/steve/projects/odoo/custom/Indocasa',
          timestamp: '2026-12-10T04:00:00Z',
          message: { role: 'user', content: 'Fix invoice with token Bearer sk-secret-999999999999' },
        }),
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'cli',
          cwd: '/home/steve/projects/odoo/custom/Indocasa',
          timestamp: '2026-12-10T04:00:02Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done fixing invoice.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Disallowed session outside Indocasa
    writeFileSync(
      join(otherProj, 'sess-other.jsonl'),
      JSON.stringify({
        type: 'user',
        entrypoint: 'cli',
        cwd: '/home/steve/projects/other',
        timestamp: '2026-12-10T04:00:00Z',
        message: { role: 'user', content: 'Private non-Indocasa chat' },
      }) + '\n',
      'utf8',
    );

    // Already mirrored session (must be skipped)
    writeFileSync(
      join(indocasaProj, 'sess-mirror.jsonl'),
      JSON.stringify({
        type: 'user',
        entrypoint: 'cli',
        cwd: '/home/steve/projects/odoo/custom/Indocasa',
        timestamp: '2026-12-10T04:00:00Z',
        message: { role: 'user', content: 'Already mirrored' },
        habblaudMirror: { from: 'agy', id: 'abc', host: 'windows' },
      }) + '\n',
      'utf8',
    );

    const accounts = new AccountsService({ dirs: [claudeDir], home: root, env: {}, onChange: () => {} });
    const feed = new IndocasaFeed({ enabled: true, feedDir, allowList: ALLOW, accounts, onWsl: true });

    const r1 = feed.sync();
    expect(r1.written).toBe(1);
    const outFiles = readdirSync(feedDir);
    expect(outFiles).toHaveLength(1);
    const outPath = join(feedDir, outFiles[0]);
    expect(isMirrorFile(outPath)).toBe(true);
    const content = readFileSync(outPath, 'utf8');
    expect(content).not.toContain('sk-secret-999999999999');
    expect(content).not.toContain('Private non-Indocasa chat');
    expect(content).toContain('"entrypoint":"cli"');
    expect(content).toContain('"habblaudMirror"');

    // Second sync without changes writes 0
    const r2 = feed.sync();
    expect(r2.written).toBe(0);
  });
});
