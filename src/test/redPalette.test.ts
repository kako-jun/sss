import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 赤系ユーティリティの許可範囲を DESIGN.md §2 / §4 に固定する。
// 根拠: §2 で赤はエラー専用色であり text-red-400 系のみが定義される。§4 の
// Confirm danger ボタンだけは例外的に bg-red-950/60 と hover:bg-red-900/60 を
// 規定する。つまり「red-400 だけ許可」という単純な規則は正規の danger ボタンで
// 落ちるため、許可はユーティリティ種別ごとに分ける:
//   text: {400} / bg: {900, 950}
// それ以外の赤（別シェード、border/ring/from/to 等の別種別）は全て禁止。
// 修正前は HistorySection の text-red-300/80 と SectionErrors の
// hover:text-red-300 がこの規則に違反していた。
//
// 走査方式: tailwindOpacity.test.ts の OPACITY_CLASS_RE と同じ骨格の raw 正規表現。
// バリアント接頭辞（hover: 等）は読み飛ばす。対象は .ts / .tsx（テストと setup.ts は除外）。
// 限界: 文字列として直接書かれたクラスのみ対象で、動的組み立てや .css は対象外
// （既存スキャンテストと同水準）。
// 注意: raw 正規表現走査のため、コメント中に書かれた赤クラス名も数えてしまう。
// ただしそれは禁止方向への誤検出（fail-safe）にしかならず、違反の見逃しにはならない。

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

const RED_CLASS_RE =
  /(?<![\w-])(?:[\w-]+:)*(bg|text|border|ring-offset|ring|from|to|via|fill|stroke|divide|outline|shadow|accent|caret|decoration|placeholder)-red-(\d+)/g;

const ALLOWED_RED: Record<string, ReadonlySet<number>> = {
  text: new Set([400]),
  bg: new Set([900, 950]),
};

/** 違反した赤クラス（バリアント接頭辞込みのマッチ全体）を返す。 */
function findRedViolations(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(RED_CLASS_RE)) {
    const kind = m[1];
    const shade = Number(m[2]);
    if (!ALLOWED_RED[kind]?.has(shade)) out.push(m[0]);
  }
  return out;
}

/** 許可・違反を問わずマッチした赤クラスの総数（vacuous-pass 防止用）。 */
function countRedClasses(text: string): number {
  return [...text.matchAll(RED_CLASS_RE)].length;
}

describe('赤パレット検出器の自己検証', () => {
  it('禁止例を違反として拾う', () => {
    // 正規表現はシェードまでをマッチし、不透明度サフィックス（/80 等）は含まない
    const bad: Array<[string, string]> = [
      ['text-red-300/80', 'text-red-300'],
      ['hover:text-red-300', 'hover:text-red-300'],
      ['bg-red-500', 'bg-red-500'],
      ['border-red-400', 'border-red-400'],
      // ring-offset も走査する。400 は text/bg 以外の種別では許可されない
      ['ring-offset-red-400', 'ring-offset-red-400'],
    ];
    for (const [cls, matched] of bad) {
      expect(findRedViolations(`className="${cls}"`), cls).toEqual([matched]);
    }
  });

  it('許可例を違反として拾わない', () => {
    const good = [
      'text-red-400/80',
      'hover:text-red-400/90',
      'bg-red-950/60',
      'hover:bg-red-900/60',
    ];
    for (const cls of good) {
      expect(findRedViolations(`className="${cls}"`), cls).toEqual([]);
    }
  });
});

describe('ソース中の赤ユーティリティは DESIGN §2/§4 の許可範囲のみ', () => {
  it('text は 400 のみ、bg は 900/950 のみ、それ以外の赤は無い', () => {
    const problems: string[] = [];
    let found = 0;
    for (const file of listSourceFiles(SRC_DIR)) {
      const text = readFileSync(file, 'utf8');
      found += countRedClasses(text);
      for (const cls of findRedViolations(text)) {
        problems.push(
          `${relative(ROOT, file)}: "${cls}" は許可範囲外（text は red-400 のみ、bg は red-900/950 のみ）`,
        );
      }
    }
    expect(found).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
});
