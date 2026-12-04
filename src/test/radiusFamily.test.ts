import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 角丸の族を DESIGN.md §4 / §6 に固定する。
// 規則: rounded-md は全面禁止（側面・角バリエーション rounded-t-md /
// rounded-tl-md 等も含む）。bare の rounded は原則禁止だが、下記 ALLOWLIST の
// 4件だけは §4/§6 の規定・用例に根拠があるため許可する。rounded-lg / rounded-full /
// rounded-2xl / rounded-xl（§4 サブメニュー）/ rounded-b / rounded-t-lg 等は
// 正規の値であり対象外 —— そのため検出は厳密なトークン境界で行い、
// rounded-lg 等を誤検出しない。
// 修正前は LanguageSection の rounded-md と、HistorySection のアイコンボタン+
// サブメニュー+メニュー項目3件、PickSection のボタン、IntervalSection の input、
// Thumbnail のコンテナの bare rounded（約7件）が違反していた。
//
// 走査方式: raw 正規表現（厳密境界）。対象は .ts も含む（.ts 側に書かれた
// クラス文字列も拾うため .ts 除外は不可）。テストと setup.ts は除外。
// ALLOWLIST の各エントリは「まだツリーに存在すること」も検証する
// （userSelect.test.ts の EXPECTED と同じ陳腐化検出）: ソース側で rounded が
// 消えたらエントリ側も消すよう強制する。

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_DIR = join(ROOT, 'src');

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\./.test(entry.name) &&
      entry.name !== 'setup.ts'
    ) {
      out.push(full);
    }
  }
  return out;
}

// -md の前に側面・角インフィックス（-t / -tl 等、-[a-z]{1,2}）が入る形も拾う。
// rounded-t-lg のような別サイズの側面形は -md で終わらないため誤検出しない。
const ROUNDED_MD_RE = /(?<![\w-])rounded(?:-[a-z]{1,2})?-md(?![\w-])/g;
const BARE_ROUNDED_RE = /(?<![\w-])rounded(?![\w-])/g;

function countMatches(text: string, re: RegExp): number {
  return [...text.matchAll(re)].length;
}

interface RoundedAllowEntry {
  /** src からの相対パス */
  file: string;
  /** その出現を特定する部分文字列（存在検証用） */
  needle: string;
  reason: string;
}

const ALLOWLIST: RoundedAllowEntry[] = [
  {
    file: 'App.tsx',
    needle: 'rounded border border-white/10 bg-white/8',
    reason: '§6 キーバッジ: インラインヒント内のキーキャップ chip',
  },
  {
    file: 'components/Settings/ExcludeRulesSection.tsx',
    needle: 'rounded bg-white/10 text-white/50',
    reason: '§6 が名指しする日付ルールのタグ span',
  },
  {
    file: 'components/ShortcutsOverlay.tsx',
    needle: 'rounded text-white/70',
    reason: '§6 キーバッジ: <dt> のキー表示',
  },
  {
    file: 'components/Settings/VideoSection.tsx',
    needle: 'rounded border border-white/8',
    reason:
      '§4 Select のコードブロックが rounded を逐語で規定する（§4/§6 の緊張は DESIGN 側の問題であり、ここでは §4 の逐語規定に従う）',
  },
];

describe('角丸検出器の自己検証', () => {
  it('禁止例を拾う', () => {
    expect(countMatches('className="rounded-md"', ROUNDED_MD_RE)).toBe(1);
    // 側面・角バリエーションの -md も拾う
    expect(countMatches('className="rounded-t-md"', ROUNDED_MD_RE)).toBe(1);
    expect(countMatches('className="rounded-tl-md"', ROUNDED_MD_RE)).toBe(1);
    expect(countMatches('className="rounded"', BARE_ROUNDED_RE)).toBe(1);
    expect(countMatches("highlight.className = 'rounded bg-white/10'", BARE_ROUNDED_RE)).toBe(1);
  });

  it('正規の rounded-* を誤検出しない', () => {
    const good = [
      'rounded-lg',
      'rounded-full',
      'rounded-2xl',
      'rounded-xl',
      'rounded-b',
      'rounded-t-lg',
    ];
    for (const cls of good) {
      expect(countMatches(`className="${cls}"`, ROUNDED_MD_RE), cls).toBe(0);
      expect(countMatches(`className="${cls}"`, BARE_ROUNDED_RE), cls).toBe(0);
    }
    // 語の一部も拾わない
    expect(countMatches('unrounded roundedness', BARE_ROUNDED_RE)).toBe(0);
  });
});

describe('ソース中の角丸は DESIGN §4/§6 の族のみ', () => {
  it('rounded-md（側面・角バリエーション含む）は存在しない', () => {
    const problems: string[] = [];
    let roundedSeen = 0;
    for (const file of listSourceFiles(SRC_DIR)) {
      const text = readFileSync(file, 'utf8');
      roundedSeen += countMatches(text, /rounded/g);
      const n = countMatches(text, ROUNDED_MD_RE);
      if (n > 0) problems.push(`${relative(ROOT, file)}: rounded-md ×${n}`);
    }
    expect(roundedSeen).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('bare rounded は ALLOWLIST の4件ちょうどで、各エントリが現存する', () => {
    const perFile = new Map<string, number>();
    let found = 0;
    for (const file of listSourceFiles(SRC_DIR)) {
      const n = countMatches(readFileSync(file, 'utf8'), BARE_ROUNDED_RE);
      if (n > 0) {
        perFile.set(relative(SRC_DIR, file), n);
        found += n;
      }
    }
    expect(found).toBeGreaterThan(0);

    // 許可外ファイルでの出現・許可ファイルでの件数超過を検出する
    const expected = new Map<string, number>();
    for (const entry of ALLOWLIST) {
      expected.set(entry.file, (expected.get(entry.file) ?? 0) + 1);
    }
    expect(Object.fromEntries(perFile)).toEqual(Object.fromEntries(expected));

    // 陳腐化検出: 各エントリの出現がまだソースに残っていること
    for (const entry of ALLOWLIST) {
      const text = readFileSync(join(SRC_DIR, entry.file), 'utf8');
      expect(text.includes(entry.needle), `${entry.file}: ${entry.reason}`).toBe(true);
    }
  });
});
