import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// 入れ子不透明度の実効コントラストを固定する（意図的に狭い規則）。
// §4 の hover-reveal 署名 —— resting の opacity-N（0<N<100）と
// group-hover:opacity-100 または focus-visible:opacity-100 を併せ持つ要素 —— の
// 子孫が resting の text-white/M を持つとき、実効不透明度 (N/100)×(M/100) が
// 0.20 未満なら違反とする。親が薄く見せている間、子テキストまで二重に薄まって
// 読めなくなるのを防ぐ。署名要素自身が resting の text-white/M を持つ場合も、
// 子孫と同じく自身の N との積で評価する（自身のテキストも同じく二重に薄まる）。
// 閾値は 0.20 で固定（上げるな）: 修正後のツリーは 0.40×0.60=0.24 にあり、
// 0.25 では正規の現行形が落ちてしまう。
// 修正前に落ちるのは ExcludeRulesSection の1件のみ（アイコンが /40 で 0.16）。
// HistorySection / PickSection はもともと /60（0.24）で合格だった。
//
// 走査方式: TS 構文木、.tsx のみ。入れ子の署名要素が重なったら最も近い祖先の
// 署名が勝つ。既知の盲点（範囲外として明記）:
// - 動的 className（classTokens が null を返す式）は判定不能として SKIP する
//   （offender にはしない）。
// - 文字列定数経由の opacity（idle-fade 等）は署名の対象に含めない（意図的）。
// - コンポーネントを跨いだ合成と index.css のクラスは見えない。

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_DIR = join(ROOT, 'src');

function listTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsxFiles(full));
    } else if (/\.tsx$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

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

function classTokensOf(
  el: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  sf: ts.SourceFile,
): string[] | null {
  const attr = el.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className',
  );
  return attr ? classTokens(attr.initializer) : null;
}

/** hover-reveal 署名なら resting opacity の N、そうでなければ null。 */
function signatureN(tokens: string[]): number | null {
  let n: number | null = null;
  let reveal = false;
  for (const t of tokens) {
    const m = t.match(/^opacity-(\d+)$/);
    if (m) {
      const v = Number(m[1]);
      if (v > 0 && v < 100) n = v;
    }
    if (t === 'group-hover:opacity-100' || t === 'focus-visible:opacity-100') reveal = true;
  }
  return reveal ? n : null;
}

const THRESHOLD = 0.2;

interface NestedScan {
  /** 署名の子孫で評価した全ての実効不透明度 */
  products: number[];
  offenders: string[];
}

function scanSource(src: string): NestedScan {
  const sf = ts.createSourceFile('x.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const products: number[] = [];
  const offenders: string[] = [];
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const checkDescendant = (
    el: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
    tokens: string[],
    ctxN: number,
  ) => {
    for (const t of tokens) {
      const m = t.match(/^text-white\/(\d+)$/);
      if (!m) continue;
      // 浮動小数の誤差で 0.24 等の期待値と比較がずれないよう丸めて保持する
      const product = Math.round(((ctxN / 100) * (Number(m[1]) / 100)) * 10000) / 10000;
      products.push(product);
      if (product < THRESHOLD - 1e-9) {
        offenders.push(
          `<${el.tagName.getText(sf)}> の "${t}" は親 opacity-${ctxN} との積 ${product.toFixed(2)} < ${THRESHOLD} (line ${lineOf(el)})`,
        );
      }
    }
  };

  const visit = (node: ts.Node, ctx: number | null) => {
    if (ts.isJsxElement(node)) {
      const tokens = classTokensOf(node.openingElement, sf);
      if (ctx !== null && tokens) checkDescendant(node.openingElement, tokens, ctx);
      const own = tokens ? signatureN(tokens) : null;
      // 署名要素自身の resting text-white/M も自身の N との積で評価する
      if (own !== null && tokens) checkDescendant(node.openingElement, tokens, own);
      const childCtx = own ?? ctx;
      for (const child of node.children) visit(child, childCtx);
      return;
    }
    if (ts.isJsxSelfClosingElement(node)) {
      const tokens = classTokensOf(node, sf);
      if (ctx !== null && tokens) checkDescendant(node, tokens, ctx);
      const own = tokens ? signatureN(tokens) : null;
      if (own !== null && tokens) checkDescendant(node, tokens, own);
      return;
    }
    ts.forEachChild(node, (c) => visit(c, ctx));
  };
  visit(sf, null);
  return { products, offenders };
}

describe('入れ子不透明度検出器の自己検証', () => {
  it('署名 × text-white/40（積 0.16）を違反として拾う', () => {
    const scan = scanSource(
      'const x = <button className="opacity-40 group-hover:opacity-100"><X className="text-white/40" /></button>;',
    );
    expect(scan.products).toEqual([0.16]);
    expect(scan.offenders).toHaveLength(1);
  });

  it('署名 × text-white/60（積 0.24）と /80 ラベル（積 0.32）は合格', () => {
    const scan = scanSource(
      'const x = <button className="opacity-40 group-hover:opacity-100 focus-visible:opacity-100"><X className="text-white/60" /></button>;',
    );
    expect(scan.products).toEqual([0.24]);
    expect(scan.offenders).toEqual([]);
    const label = scanSource(
      'const x = <button className="opacity-40 group-hover:opacity-100"><span className="text-white/80">label</span></button>;',
    );
    expect(label.products).toEqual([0.32]);
    expect(label.offenders).toEqual([]);
  });

  it('署名要素自身の text-white も積で評価する（/40 は違反、/60 は合格）', () => {
    const bad = scanSource(
      'const x = <button className="opacity-40 group-hover:opacity-100 text-white/40">label</button>;',
    );
    expect(bad.products).toEqual([0.16]);
    expect(bad.offenders).toHaveLength(1);
    const good = scanSource(
      'const x = <button className="opacity-40 group-hover:opacity-100 text-white/60">label</button>;',
    );
    expect(good.products).toEqual([0.24]);
    expect(good.offenders).toEqual([]);
  });

  it('opacity-0 のコンテナは署名ではない（範囲外）', () => {
    const scan = scanSource(
      'const x = <div className="opacity-0 group-hover:opacity-100"><span className="text-white/30">tip</span></div>;',
    );
    expect(scan.products).toEqual([]);
    expect(scan.offenders).toEqual([]);
  });

  it('動的 className の子孫は SKIP する（offender にしない）', () => {
    const scan = scanSource(
      'const x = <button className="opacity-40 group-hover:opacity-100"><X className={cn("text-white/40")} /></button>;',
    );
    expect(scan.products).toEqual([]);
    expect(scan.offenders).toEqual([]);
  });
});

// 実ツリー走査はファイル単位に分割する（この VM では全ファイル一括パースが
// 5000ms のテストタイムアウトを超えるため）。積の集計はモジュール状態に貯め、
// 最後の it で vacuous-pass 防止と現行形の固定を検証する。
// 注意: このモジュール状態の集計ガードはファイル内の実行順序に依存する
// （it.each の各ケースが最後の集計 it より前に走る前提）。シャッフル実行が
// 有効化されたら、このガードは再構成が必要。
const accProducts: number[] = [];

describe('ソース中の hover-reveal 署名の子孫テキストは実効 0.20 以上', () => {
  it.each(listTsxFiles(SRC_DIR).map((f) => [relative(SRC_DIR, f), f] as const))(
    '%s: 署名の子孫に実効 0.20 未満のテキストが無い',
    (_rel, file) => {
      const scan = scanSource(readFileSync(file, 'utf8'));
      accProducts.push(...scan.products);
      expect(scan.offenders).toEqual([]);
    },
  );

  it('現行の署名×text-white はちょうど3件すべて積 0.24', () => {
    // 署名×text-white は ExcludeRulesSection / HistorySection / PickSection の
    // 3件、すべて 0.40×0.60（0件なら走査が壊れている vacuous-pass として落とす）
    expect(accProducts).toHaveLength(3);
    for (const p of accProducts) expect(p).toBeCloseTo(0.24, 10);
  });
});
