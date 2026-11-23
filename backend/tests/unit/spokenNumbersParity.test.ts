import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('axios', () => {
  const post = vi.fn(async () => ({ data: Buffer.from('RIFF') }));
  return { default: { post, get: vi.fn(), isAxiosError: () => false } };
});

import axios from 'axios';
import { spokenNumbers } from '../../src/services/voicepeak/spokenNumbers.js';
import { VoicepeakClient } from '../../src/services/voicepeak/client.js';

// The head's tests/spokenNumbers.test.ts table, copied. The rule lives in two places (head and body), so both are held to the same table.
const READ: Array<[string, string]> = [
  ['体力5/20', '体力、20のうち5'],
  ['体力が5/20まで減っちゃった', '体力が、20のうち5まで減っちゃった'],
  ['体力 4/20、やばい', '体力、20のうち4、やばい'],
  ['満腹度が14/20まで下がった', '満腹度が、20のうち14まで下がった'],
  ['HP 7/20', 'HP、20のうち7'],
  ['体力 4.5/20', '体力、20のうち4.5'],
  ['体力 0/20', '体力、20のうち0'],
  ['体力は 20/20', '体力は、全部'],
  ['体力 5 / 20', '体力、20のうち5'],
  ['体力5/20、満腹度12/20', '体力、20のうち5、満腹度、20のうち12'],
  ['[whispers] 体力5/20', '[whispers] 体力、20のうち5'],
  ['羊毛 3/3個', '羊毛 3個とも'],
  ['骨粉 12/64個', '骨粉、64個のうち12個'],
  ['羊毛 1/5個', '羊毛、5個のうち1個'],
  ['耐久 30/32', '耐久、32のうち30'],
];
const LEFT = [
  '5/20', '10/20 に集合', '12:30に会おう', '(-58, 85)', '座標は 120, 64, -300', '11/24の夜', '今日は11/24だよ',
  '2026/11/24 に撮影', '2026/11/24 体力満タン', 'https://example.com/5/20', '/usr/local/5/20/bin', '体力が減った',
  '1/2個', '1/3本', '羊毛 1/4個', '羊毛 3/4本', '体力5/20/3', '[whispers] ふふ', '',
];

describe('spokenNumbers in the body (VOICEPEAK)', () => {
  it.each(READ)('reads %s as %s', (written, spoken) => { expect(spokenNumbers(written)).toBe(spoken); });
  it.each(LEFT)('leaves %s alone', text => { expect(spokenNumbers(text)).toBe(text); });
  it('is idempotent', () => {
    const once = spokenNumbers('体力が5/20まで減った。骨粉 12/64個');
    expect(spokenNumbers(once)).toBe(once);
  });

  // Where the head's source is on this machine (the local worktrees: SHANNON_HEAD_DIR, or the release-head-1124 worktree), the two must
  // give the same result for every line; where it is not (CI of this repository), only the table above holds them.
  const headFile = [process.env.SHANNON_HEAD_DIR, '/mnt/c/Shannon/wt/release-head-1124', 'C:/Shannon/wt/release-head-1124']
    .filter((d): d is string => !!d)
    .map(d => `${d}/services/api/src/infra/models/spokenNumbers.ts`)
    .find(f => existsSync(f)) ?? null;
  (headFile ? it : it.skip)('gives the same result as the head', async () => {
    const head = (await import(pathToFileURL(headFile!).href)) as { spokenNumbers: (t: string) => string };
    for (const text of [...READ.map(r => r[0]), ...LEFT, '体力が5/20まで減った。骨粉 12/64個', '満腹度8/20、体力 3/20、羊毛 7/64個']) {
      expect(spokenNumbers(text)).toBe(head.spokenNumbers(text));
    }
  });
  // The words and counters the rule knows, and its thresholds, are not all in the table; where the head is here the code itself must be identical,
  // so a word added or a number changed in only one of the two fails (the header comment may differ).
  (headFile ? it : it.skip)('has the same code as the head', () => {
    const code = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n').replace(/^[\s\S]*?(?=^const STAT_WORDS)/m, '');
    const bodyFile = new URL('../../src/services/voicepeak/spokenNumbers.ts', import.meta.url);
    expect(code(fileURLToPath(bodyFile))).toBe(code(headFile!));
  });
});

describe('every VOICEPEAK path reads the count', () => {
  const sent = () => (axios.post as unknown as ReturnType<typeof vi.fn>).mock.calls.map(c => (c[1] as { text: string }).text);
  it('synthesize, synthesizePreprocessed and the katakana step', async () => {
    const client = VoicepeakClient.getInstance();
    (axios.post as unknown as ReturnType<typeof vi.fn>).mockClear();
    await client.synthesize('体力が5/20まで減った');
    await client.synthesizePreprocessed('体力が5/20まで減った');
    expect(sent()).toEqual(['体力が、20のうち5まで減った', '体力が、20のうち5まで減った']);
    expect(await client.convertEnglishToKatakana('満腹度12/20')).toBe('満腹度、20のうち12');
  });
});
