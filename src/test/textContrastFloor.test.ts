import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// text-white/N の値を DESIGN.md §2 Text テーブルとコントラスト下限に固定する。
//
// (A) テーブル所属: text-white/N の N は §2 Text テーブルの段
//     {80,70,60,50,45,40,30,25,20,15} か、文書化された例外 {75, 90} のみ。
//     75 = §4 Floating Control Bar のファイル名 text-white/75（group-hover:/hover:
//     でも使用）、90 = §4 アイコンボタンの hover/focus text-white/90。この2例外が
//     無いと現行ツリーが落ちるため、理由付きで値→理由マップに明記する。
//     修正前の /55 と /85 はテーブル外として落ちる。
// (B) コントラスト下限: バリアント無し（resting）の text-white/N（N<50）が、
//     テキスト内容を持つ要素に付いていたら違反。テキスト内容とは、JSX 子に
//     空白でない JsxText、または文字列でない式の子（{t(...)}、{count} 等）が
//     あること。句読点のみの JsxText / 文字列（' · ' 等の装飾的区切り、§4 が
//     免除）はテキスト内容とみなさない。バリアント付き（disabled:、
//     placeholder:、hover: 等）とアイコンのみの要素は (B) の範囲外。
//     修正前は App.tsx の text-white/25（pleaseWait）と text-white/40
//     （進捗カウント）が、どちらも式の子を持つため落ちていた。
//
// 開示: 動的 className（classTokens が null を返す式、cn(...) 等）を持つ要素は
// 判定不能のため、(B) の集計からは完全に除外する（restingElements にも
// floorOccurrences にも数えない。nestedOpacity.test.ts の開示と同水準）。
//
// 走査方式: TS 構文木（ts.createSourceFile）で文字列リテラルだけを見る。
// raw 正規表現は禁止 — OverlayUI.tsx に旧 text-white/30〜40 へ言及するコメントが
// あり、raw 走査では誤検出するため。対象は .tsx と .ts の文字列リテラル。
// 定数の扱い（(B) の範囲判断）: 文字列定数（const X = '...'）は「テキスト内容を
// 持つか」を構文からは判定できないため、resting の text-white/N（N<50）を含む
// 定数は occurrence として数え、許可は ALLOWLIST の明示エントリだけに限る。
// 現行ツリーで該当するのは OverlayUI.tsx の ICON_BTN_DISABLED のみ
// （§2 で /20 は非活性アイコンの既定色）。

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

const TABLE_STOPS: ReadonlySet<number> = new Set([80, 70, 60, 50, 45, 40, 30, 25, 20, 15]);

const DOCUMENTED_EXCEPTIONS: Record<number, string> = {
  75: '§4 Floating Control Bar のファイル名 text-white/75（group-hover:/hover: でも使用）',
  90: '§4 アイコンボタンの hover/focus 用 text-white/90',
};

const TEXT_WHITE_TOKEN_RE = /^(?:[\w-]+:)*text-white\/(\d+)$/;
const RESTING_TEXT_WHITE_RE = /^text-white\/(\d+)$/;

/** selectDark.test.ts の classTokens と同じ方針（文字列リテラルのみ、${} 隣接断片は除外）。 */
function classTokens(node: ts.Node | undefined): string[] | null {
  if (!node) return null;
  if (ts.isStringLiteralLike(node)) return node.text.split(/\s+/).filter(Boolean);
  if (ts.isTemplateExpression(node)) {
    const joined =
      node.head.text + node.templateSpans.map((sp) => '\u0000' + sp.literal.text).join('');
    return joined.split(/\s+/).filter((t) => t !== '' && !t.includes('\u0000'));
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return classTokens(node.expression);
  }
  if (ts.isJsxExpression(node)) return classTokens(node.expression);
  return null;
}

/** 文字・数字を含まない文字列は装飾（区切り等）とみなす。 */
function isPunctuationOnly(s: string): boolean {
  return !/[\p{L}\p{N}]/u.test(s);
}

/** JSX 要素が直接のテキスト内容（空白・句読点のみを除く）を持つか。 */
function hasTextContent(el: ts.JsxElement): boolean {
  for (const child of el.children) {
    if (ts.isJsxText(child)) {
      if (child.text.trim() !== '' && !isPunctuationOnly(child.text)) return true;
    } else if (ts.isJsxExpression(child)) {
      const expr = child.expression;
      if (!expr) continue; // コメントのみの {} は内容なし
      if (ts.isStringLiteralLike(expr)) {
        if (expr.text.trim() !== '' && !isPunctuationOnly(expr.text)) return true;
      } else {
        return true; // {t(...)}、{count} 等はテキスト内容
      }
    }
    // 入れ子の JSX 要素の子は「直接のテキスト内容」には数えない（範囲外）
  }
  return false;
}

interface FloorOccurrence {
  kind: 'jsx' | 'const';
  detail: string;
}

interface FileScan {
  tableViolations: string[];
  tokenCount: number;
  floorOccurrences: FloorOccurrence[];
  restingElements: number;
}

function scanSource(fileName: string, src: string): FileScan {
  const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, kind);
  const out: FileScan = {
    tableViolations: [],
    tokenCount: 0,
    floorOccurrences: [],
    restingElements: 0,
  };
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node) => {
    // (A): 全文字列リテラルの text-white/N トークンをテーブルと照合する
    if (ts.isStringLiteralLike(node)) {
      for (const token of node.text.split(/\s+/)) {
        const m = token.match(TEXT_WHITE_TOKEN_RE);
        if (m) {
          out.tokenCount++;
          const n = Number(m[1]);
          if (!TABLE_STOPS.has(n) && !(n in DOCUMENTED_EXCEPTIONS)) {
            out.tableViolations.push(`"${token}" (line ${lineOf(node)})`);
          }
        }
      }
    }

    // (B) 定数: resting text-white/N (N<50) を含む文字列定数は occurrence
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer) &&
      ts.isIdentifier(node.name)
    ) {
      for (const token of node.initializer.text.split(/\s+/)) {
        const m = token.match(RESTING_TEXT_WHITE_RE);
        if (m && Number(m[1]) < 50) {
          out.floorOccurrences.push({
            kind: 'const',
            detail: `${node.name.text} = '${node.initializer.text}' (line ${lineOf(node)})`,
          });
        }
      }
    }

    // (B) JSX: resting text-white/N (N<50) + テキスト内容あり
    if (ts.isJsxElement(node)) {
      const attr = node.openingElement.attributes.properties.find(
        (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className',
      );
      const tokens = attr ? classTokens(attr.initializer) : null;
      if (tokens) {
        const resting = tokens
          .map((t) => t.match(RESTING_TEXT_WHITE_RE))
          .filter((m): m is RegExpMatchArray => m !== null);
        if (resting.length > 0) out.restingElements++;
        if (hasTextContent(node)) {
          for (const m of resting) {
            if (Number(m[1]) < 50) {
              out.floorOccurrences.push({
                kind: 'jsx',
                detail: `"${m[0]}" を持つ <${node.openingElement.tagName.getText(sf)}> (line ${lineOf(node)})`,
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// (B) の許可はこの1件のみ: §2 で text-white/20 は非活性アイコンの既定色であり、
// ICON_BTN_DISABLED はアイコンボタン専用の定数（テキストには使われない）。
const FLOOR_ALLOWLIST: Array<{ file: string; needle: string; reason: string }> = [
  {
    file: 'components/OverlayUI.tsx',
    needle: 'ICON_BTN_DISABLED',
    reason: '§2: /20 は非活性アイコンの既定色。アイコンボタン専用定数',
  },
];

describe('text-white 検出器の自己検証', () => {
  it('(A) テーブル外の値を拾い、段と例外は拾わない', () => {
    expect(scanSource('x.ts', "const a = 'text-white/55';").tableViolations).toHaveLength(1);
    expect(scanSource('x.ts', "const a = 'text-white/85';").tableViolations).toHaveLength(1);
    expect(scanSource('x.ts', "const a = 'text-white/50';").tableViolations).toEqual([]);
    expect(scanSource('x.ts', "const a = 'text-white/75';").tableViolations).toEqual([]);
    expect(scanSource('x.ts', "const a = 'hover:text-white/90';").tableViolations).toEqual([]);
  });

  it('(A) コメント中の text-white は拾わない（構文木走査のため）', () => {
    const scan = scanSource('x.tsx', "// 旧 text-white/55 は暗い\nconst a = 'text-white/80';");
    expect(scan.tableViolations).toEqual([]);
    expect(scan.tokenCount).toBe(1);
  });

  it('(A)(B) チャートのインク色 rgba(255,255,255,0.55) は text-white として拾わない', () => {
    const scan = scanSource('x.ts', "const ink = 'rgba(255,255,255,0.55)';");
    expect(scan.tokenCount).toBe(0);
    expect(scan.tableViolations).toEqual([]);
    expect(scan.floorOccurrences).toEqual([]);
  });

  it('(B) テキスト内容を持つ resting <50 を拾う', () => {
    const bad1 = scanSource(
      'x.tsx',
      'const x = <div className="text-white/25">{t(\'pleaseWait\')}</div>;',
    );
    expect(bad1.floorOccurrences).toHaveLength(1);
    const bad2 = scanSource('x.tsx', 'const x = <div className="text-white/40">{count}</div>;');
    expect(bad2.floorOccurrences).toHaveLength(1);
    const bad3 = scanSource('x.tsx', 'const x = <p className="text-white/30">hello</p>;');
    expect(bad3.floorOccurrences).toHaveLength(1);
  });

  it('(B) 区切り・アイコンのみ・バリアント付きは拾わない', () => {
    expect(
      scanSource('x.tsx', 'const x = <span className="text-white/20">{\' · \'}</span>;')
        .floorOccurrences,
    ).toEqual([]);
    expect(
      scanSource('x.tsx', 'const x = <button className="text-white/20"><X /></button>;')
        .floorOccurrences,
    ).toEqual([]);
    expect(
      scanSource('x.tsx', 'const x = <button className="disabled:text-white/30">label</button>;')
        .floorOccurrences,
    ).toEqual([]);
    expect(
      scanSource('x.tsx', 'const x = <div className="text-white/50">{count}</div>;')
        .floorOccurrences,
    ).toEqual([]);
  });

  it('(B) 文字列定数も対象に含む', () => {
    const scan = scanSource('x.ts', "const C = 'text-white/20 cursor-not-allowed';");
    expect(scan.floorOccurrences).toHaveLength(1);
    expect(scan.floorOccurrences[0].kind).toBe('const');
  });
});

// 実ツリーの走査はファイル単位に分割する（この VM では全ファイル一括パースが
// 5000ms のテストタイムアウトを超えるため）。集計はモジュール状態に貯め、
// 最後の it で vacuous-pass 防止と許可エントリの陳腐化を検証する。
// 注意: このモジュール状態の集計ガードはファイル内の実行順序に依存する
// （it.each の各ケースが最後の集計 it より前に走る前提）。シャッフル実行が
// 有効化されたら、このガードは再構成が必要。
const acc = { tokenCount: 0, restingElements: 0, allowlistHits: new Set<string>() };

describe('ソース中の text-white/N は DESIGN §2 テーブル内', () => {
  it.each(listSourceFiles(SRC_DIR).map((f) => [relative(SRC_DIR, f), f] as const))(
    '%s: (A) テーブルの段か例外のみ、(B) resting <50 はテキスト要素に付かない',
    (rel, file) => {
      const scan = scanSource(file, readFileSync(file, 'utf8'));
      acc.tokenCount += scan.tokenCount;
      acc.restingElements += scan.restingElements;
      expect(scan.tableViolations, '(A) §2 テーブル外の値').toEqual([]);
      const offenders: string[] = [];
      for (const occ of scan.floorOccurrences) {
        const allowed = FLOOR_ALLOWLIST.find(
          (e) => e.file === rel && occ.detail.includes(e.needle),
        );
        if (allowed) {
          acc.allowlistHits.add(allowed.needle);
        } else {
          offenders.push(occ.detail);
        }
      }
      expect(offenders, '(B) 下限違反').toEqual([]);
    },
  );

  it('走査ガードと許可エントリの陳腐化チェック', () => {
    expect(acc.tokenCount).toBeGreaterThan(0);
    expect(acc.restingElements).toBeGreaterThan(0);
    // 陳腐化検出: 許可エントリは実在する occurrence に対応していること
    for (const entry of FLOOR_ALLOWLIST) {
      expect(acc.allowlistHits.has(entry.needle), `${entry.file}: ${entry.reason}`).toBe(true);
    }
  });
});
