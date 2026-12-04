// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import uPlot from 'uplot';
import type { DisplayStats } from '../../types';
import { setLanguageSetting } from '../../lib/i18n/store';
import { CHART_HEIGHT, barFillValues, buildDisplayCountOptions } from './displayCountPlot';

// #67: uPlot 本体は jsdom（canvas 無し）で描けないため、オプション組み立て関数が返す
// 設定値・フック（canvas 重ね描き・ツールチップ）を偽の uPlot インスタンスで直接叩いて固定する。

const stats: DisplayStats = {
  files: 10,
  min: 1,
  max: 4,
  mean: 2.5,
  bins: [
    { count: 1, files: 2 },
    { count: 3, files: 5 },
    { count: 4, files: 3 },
  ],
};

type Fn = (...args: unknown[]) => unknown;
const asFn = (v: unknown): Fn => v as Fn;

describe('buildDisplayCountOptions structure (#67)', () => {
  it('uses the given width and the fixed chart height', () => {
    const opts = buildDisplayCountOptions(stats, 480, 'ja');
    expect(opts.width).toBe(480);
    expect(opts.height).toBe(CHART_HEIGHT);
    expect(CHART_HEIGHT).toBe(200);
    expect(opts.padding).toEqual([20, 8, 0, 0]);
  });

  it('hides the legend because there is a single series', () => {
    expect(buildDisplayCountOptions(stats, 480, 'ja').legend?.show).toBe(false);
  });

  it('has a time-less x scale over the padded count range', () => {
    const opts = buildDisplayCountOptions(stats, 480, 'ja');
    expect(opts.scales!.x.time).toBe(false);
    expect(asFn(opts.scales!.x.range)()).toEqual([-0.5, 5.5]);
  });

  it('starts the y scale at zero with headroom above the tallest bin', () => {
    const opts = buildDisplayCountOptions(stats, 480, 'ja');
    expect(asFn(opts.scales!.y.range)()).toEqual([0, 6]);
  });

  it('keeps a floor on the y scale when every bin is empty', () => {
    const opts = buildDisplayCountOptions({ ...stats, files: 0, bins: [] }, 480, 'ja');
    expect(asFn(opts.scales!.y.range)()).toEqual([0, 1]);
  });

  it('labels the series and axes with the current language', () => {
    const opts = buildDisplayCountOptions(stats, 480, 'ja');
    expect(opts.series.map((s) => s.label)).toEqual(['表示回数', 'ファイル数']);
    // Y 軸タイトルは出さない（グラフタイトルが系列名を兼ねる）。
    expect(opts.axes!.map((a) => a.label)).toEqual(['表示回数', undefined]);
  });

  it('follows a language switch when the options are rebuilt', () => {
    setLanguageSetting('en');
    const opts = buildDisplayCountOptions(stats, 480, 'en');
    expect(opts.series.map((s) => s.label)).toEqual(['Times shown', 'Files']);
  });

  it('draws the bar series without an outline and without point markers', () => {
    const bars = buildDisplayCountOptions(stats, 480, 'ja').series[1];
    expect(bars.width).toBe(0);
    expect(bars.points?.show).toBe(false);
  });

  it('disables cursor drag and the crosshair so the chart stays read-only', () => {
    const cursor = buildDisplayCountOptions(stats, 480, 'ja').cursor!;
    expect(cursor.x).toBe(false);
    expect(cursor.y).toBe(false);
    expect(cursor.drag).toEqual({ x: false, y: false });
  });

  it('shows integer x ticks only and thins them for wide ranges', () => {
    const xAxis = buildDisplayCountOptions(stats, 480, 'ja').axes![0];
    expect(asFn(xAxis.splits)(null, 0, -0.5, 4.5)).toEqual([0, 1, 2, 3, 4]);
    expect(asFn(xAxis.values)(null, [0, 2])).toEqual(['0', '2']);
    expect(asFn(xAxis.splits)(null, 0, -0.5, 103.5)).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it('shortens large y tick labels per locale', () => {
    const en = buildDisplayCountOptions(stats, 480, 'en').axes![1];
    expect(asFn(en.values)(null, [0, 500, 12_500])).toEqual(['0', '500', '12.5K']);
    const ja = buildDisplayCountOptions(stats, 480, 'ja').axes![1];
    expect(asFn(ja.values)(null, [15_000])).toEqual(['1.5万']);
  });

  it('thins the y axis to three integer splits (0, mid, max) so only three gridlines draw', () => {
    const yAxis = buildDisplayCountOptions(stats, 480, 'ja').axes![1];
    expect(asFn(yAxis.splits)(null, 1, 0, 6)).toEqual([0, 3, 6]);
    expect(asFn(yAxis.splits)(null, 1, 0, 6588)).toEqual([0, 3294, 6588]);
    // ファイル数に小数は出さない。中間が端と重なる狭い範囲では2本に縮む。
    expect(asFn(yAxis.splits)(null, 1, 0, 1)).toEqual([0, 1]);
  });

  it('paints the bar series with the gradient top ink for both fill and stroke', () => {
    const bars = buildDisplayCountOptions(stats, 480, 'ja').series[1];
    expect(bars.fill).toBe('rgba(255,255,255,0.62)');
    expect(bars.stroke).toBe('rgba(255,255,255,0.62)');
    expect(bars.fill).toBe(bars.stroke);
  });

  it('keeps the axis ink at the contrast floor and draws the y grid in faint white', () => {
    const [xAxis, yAxis] = buildDisplayCountOptions(stats, 480, 'ja').axes!;
    expect(xAxis.stroke).toBe('rgba(255,255,255,0.55)');
    expect(yAxis.stroke).toBe('rgba(255,255,255,0.55)');
    const grid = yAxis.grid as { stroke?: unknown; width?: unknown };
    expect(grid.stroke).toBe('rgba(255,255,255,0.05)');
    expect(grid.width).toBe(1);
    // 目盛りは splits で間引くので、刻み幅リスト（incrs）は持たない。
    expect(yAxis.incrs).toBeUndefined();
  });

  it('rounds the y mid split and collapses it when it lands on an end', () => {
    const yAxis = buildDisplayCountOptions(stats, 480, 'ja').axes![1];
    const splits = asFn(yAxis.splits);
    // 既存ケースと合わせ、全ケースで「重複なし・全て整数」を不変条件として固定する。
    const cases: Array<[number, number, number[]]> = [
      [0, 6, [0, 3, 6]],
      [0, 6588, [0, 3294, 6588]],
      [0, 1, [0, 1]],
      [0, 3, [0, 2, 3]],
      [0, 5, [0, 3, 5]],
      [0, 2, [0, 1, 2]],
      [5, 6, [5, 6]],
    ];
    for (const [min, max, expected] of cases) {
      const actual = splits(null, 1, min, max) as number[];
      expect(actual).toEqual(expected);
      expect(new Set(actual).size).toBe(actual.length);
      expect(actual.every((v) => Number.isInteger(v))).toBe(true);
    }
  });

  it('returns a single split for the degenerate y range (0, 0)', () => {
    const yAxis = buildDisplayCountOptions(stats, 480, 'ja').axes![1];
    const actual = asFn(yAxis.splits)(null, 1, 0, 0) as number[];
    // 重複なしが splits の契約。実運用では Y 範囲が最低 1 を保つため到達しない。
    expect(actual).toEqual([0]);
    expect(new Set(actual).size).toBe(actual.length);
  });

  it('hands the pinned bar size and radius to the uPlot bars builder', () => {
    type BarsFactory = NonNullable<typeof uPlot.paths.bars>;
    const spy = vi.spyOn(uPlot.paths as { bars: BarsFactory }, 'bars');
    try {
      buildDisplayCountOptions(stats, 480, 'ja');
      expect(spy).toHaveBeenCalledTimes(1);
      const builderOpts = spy.mock.calls[0][0] as unknown as {
        size?: unknown;
        radius?: unknown;
        disp?: {
          fill?: { unit?: unknown; values?: unknown };
        };
      };
      // 棒幅はスロットの 52%・最大 56px、角丸はデータ端だけ半径 0.5（基線側は 0）。
      expect(builderOpts.size).toEqual([0.52, 56]);
      expect(builderOpts.radius).toEqual([0.5, 0]);
      // グラデーション facet の結線も固定する: disp.fill が無い／unit が変わると
      // 棒ごとのグラデーション塗りが silently 落ちる。
      expect(builderOpts.disp?.fill?.unit).toBe(3);
      expect(builderOpts.disp?.fill?.values).toBe(barFillValues);
    } finally {
      spy.mockRestore();
    }
  });

  it('registers exactly one draw hook and one plugin', () => {
    const opts = buildDisplayCountOptions(stats, 480, 'ja');
    expect(opts.hooks!.draw).toHaveLength(1);
    expect(opts.plugins).toHaveLength(1);
  });
});

function fakeCtx() {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    measureText: vi.fn(() => ({ width: 40 })),
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    textBaseline: '',
    textAlign: '',
  };
}

/** x: 1 count = 20px, y: 1 file = 10px (baseline at y=200)。 */
function fakeDrawPlot(ctx: ReturnType<typeof fakeCtx> | null) {
  return {
    ctx,
    bbox: { left: 0, top: 30, width: 200, height: 170 },
    valToPos: (val: number, scale: string) => (scale === 'x' ? val * 20 : 200 - val * 10),
  } as unknown as uPlot;
}

describe('buildDisplayCountOptions draw overlay (#67)', () => {
  const draw = (u: uPlot, s: DisplayStats = stats, locale: 'ja' | 'en' = 'ja') =>
    (buildDisplayCountOptions(s, 480, locale).hooks!.draw as ((u: uPlot) => void)[])[0](u);

  it('does nothing without a canvas context (jsdom)', () => {
    expect(() => draw(fakeDrawPlot(null))).not.toThrow();
  });

  it('draws a dashed mean line at the mean position and restores the context state', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx));

    expect(ctx.setLineDash).toHaveBeenNthCalledWith(1, [3, 4]);
    expect(ctx.setLineDash).toHaveBeenLastCalledWith([]);
    expect(ctx.moveTo).toHaveBeenCalledWith(50, 26);
    expect(ctx.lineTo).toHaveBeenCalledWith(50, 200);
    expect(ctx.save).toHaveBeenCalledTimes(1);
    expect(ctx.restore).toHaveBeenCalledTimes(1);
  });

  it('labels the mean directly above the plot with one decimal', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx));
    expect(ctx.fillText).toHaveBeenCalledWith('平均 2.5', 50, 21);
  });

  it('clamps the mean label inside the plot when the mean is at the left edge', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx), { ...stats, mean: 0 });
    expect(ctx.fillText).toHaveBeenCalledWith('平均 0', 20, 21);
  });

  it('translates the mean label with the locale', () => {
    setLanguageSetting('en');
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx), stats, 'en');
    expect(ctx.fillText).toHaveBeenCalledWith('Avg 2.5', 50, 21);
  });

  it('marks a bin that would collapse below 2px with a minimum-height bar', () => {
    const ctx = fakeCtx();
    const u = {
      ...fakeDrawPlot(ctx),
      // 1 ファイル = 0.5px しか立たない（母数が巨大なとき）。
      valToPos: (val: number, scale: string) => (scale === 'x' ? val * 20 : 200 - val * 0.5),
    } as unknown as uPlot;
    draw(u, { ...stats, bins: [{ count: 1, files: 1 }] });

    expect(ctx.fillRect).toHaveBeenCalledTimes(1);
    const [x, y, w, h] = ctx.fillRect.mock.calls[0];
    expect(y).toBe(198);
    expect(h).toBe(2);
    expect(x + w / 2).toBe(20);
  });

  it('adds no marker for bins tall enough to be visible', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx));
    expect(ctx.fillRect).not.toHaveBeenCalled();
  });

  it('adds no marker for a bin with zero files', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx), { ...stats, bins: [{ count: 2, files: 0 }] });
    expect(ctx.fillRect).not.toHaveBeenCalled();
  });

  it('draws the baseline first, stronger than the gridlines, across the plot width', () => {
    const ctx = fakeCtx();
    const strokes: Array<{ style: string; width: number }> = [];
    ctx.stroke.mockImplementation(() => {
      strokes.push({ style: ctx.strokeStyle, width: ctx.lineWidth });
    });
    draw(fakeDrawPlot(ctx));

    // 基線は最初の stroke で、grid（0.05）より強い 0.14・幅 1（= max(1, round(r))）。
    expect(strokes[0]).toEqual({ style: 'rgba(255,255,255,0.14)', width: 1 });
    expect(ctx.moveTo).toHaveBeenNthCalledWith(1, 0, 200);
    expect(ctx.lineTo).toHaveBeenNthCalledWith(1, 200, 200);
  });

  it('leaves the context with the mean line ink and the mean label ink after drawing', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx));

    // 平均線が最後の stroke、平均ラベルが最後の fill になる。
    expect(ctx.strokeStyle).toBe('rgba(255,255,255,0.55)');
    expect(ctx.fillStyle).toBe('rgba(255,255,255,0.75)');
  });

  it('draws a short edge line at the data end of every non-empty bin and none for an empty bin', () => {
    const ctx = fakeCtx();
    draw(fakeDrawPlot(ctx), {
      ...stats,
      bins: [...stats.bins, { count: 2, files: 0 }],
    });

    // moveTo / lineTo は呼ばれる順にペア（基線・各エッジ・平均線）。
    const segments = ctx.moveTo.mock.calls.map((from, i) => [from, ctx.lineTo.mock.calls[i]]);
    // スロット 20px → 棒幅 min(20 * 0.52, 56) = 10.4。データ端は半径 R = 5.2 の
    // 半円なので、線の半長は深さ d = 1 での弦 √(R² − (R − d)²) = √(5.2² − 4.2²)。
    const half = Math.sqrt(5.2 * 5.2 - 4.2 * 4.2);
    for (const [cx, y] of [
      [20, 180.5],
      [60, 150.5],
      [80, 170.5],
    ] as const) {
      const edge = segments.find(([from, to]) => from[1] === y && to[1] === y);
      expect(edge).toBeDefined();
      expect(edge![0][0]).toBeCloseTo(cx - half, 10);
      expect(edge![1][0]).toBeCloseTo(cx + half, 10);
    }
    // 0 ファイルのビン（count 2、中心 x=40）にはエッジ線を引かない。
    expect(
      segments.some(([from, to]) => from[1] === to[1] && (from[0] + to[0]) / 2 === 40),
    ).toBe(false);
  });

  it('clamps the edge line of a wide bar to the semicircle chord instead of a quarter of the bar width', () => {
    const ctx = fakeCtx();
    const u = {
      ctx,
      bbox: { left: 0, top: 30, width: 400, height: 170 },
      // x: 1 count = 120px（スロット 120 → 棒幅は上限の 56 に張り付く）、y: 1 file = 20px。
      valToPos: (val: number, scale: string) => (scale === 'x' ? val * 120 : 200 - val * 20),
    } as unknown as uPlot;
    draw(u, { ...stats, bins: [{ count: 1, files: 5 }] });

    // 棒幅 56・棒高 100 → R = min(56/2, 100/2) = 28、d = 1 での弦の半長は
    // √(28² − 27²) = √55 ≈ 7.42 で、旧方式の棒幅の 1/4（14）よりずっと短い。
    const half = Math.sqrt(55);
    expect(half).toBeLessThan(56 / 4);
    const segments = ctx.moveTo.mock.calls.map((from, i) => [from, ctx.lineTo.mock.calls[i]]);
    const edge = segments.find(([from, to]) => from[1] === 100.5 && to[1] === 100.5);
    expect(edge).toBeDefined();
    expect(edge![0][0]).toBeCloseTo(120 - half, 10);
    expect(edge![1][0]).toBeCloseTo(120 + half, 10);
  });

  it('fills the tiny-bin marker with a per-bar gradient and clamps its edge line to the marker top', () => {
    const ctx = fakeCtx();
    const gradient = { addColorStop: vi.fn() };
    ctx.createLinearGradient.mockReturnValue(gradient);
    const fillStylesAtRect: unknown[] = [];
    ctx.fillRect.mockImplementation(() => {
      fillStylesAtRect.push(ctx.fillStyle);
    });
    const u = {
      ...fakeDrawPlot(ctx),
      // 1 ファイル = 0.5px しか立たない（母数が巨大なとき）。
      valToPos: (val: number, scale: string) => (scale === 'x' ? val * 20 : 200 - val * 0.5),
    } as unknown as uPlot;
    draw(u, { ...stats, bins: [{ count: 1, files: 1 }] });

    // マーカー（基線から 2px）の上下でグラデーションを作り、fillRect の塗りに使う。
    expect(ctx.createLinearGradient).toHaveBeenCalledWith(0, 198, 0, 200);
    expect(gradient.addColorStop).toHaveBeenCalledWith(0, 'rgba(255,255,255,0.62)');
    expect(gradient.addColorStop).toHaveBeenCalledWith(1, 'rgba(255,255,255,0.26)');
    expect(ctx.fillRect).toHaveBeenCalledTimes(1);
    expect(fillStylesAtRect[0]).toBe(gradient);
    // エッジ線の topY は実データ端（199.5）でなくマーカー上端（198）にクランプされる。
    // 半長は弦の幾何で決まる: マーカー高 2px から R = min(10.4/2, 2/2) = 1、
    // d = 1 なので √(1² − 0²) = 1（旧・棒幅の 1/4 = 2.6 から更新）。
    expect(ctx.moveTo).toHaveBeenCalledWith(19, 198.5);
    expect(ctx.lineTo).toHaveBeenCalledWith(21, 198.5);
  });
});

describe('barFillValues (#67)', () => {
  function fakeFacetPlot(data: (number | null)[], ctx: ReturnType<typeof fakeCtx> | null) {
    return {
      data: [[], data],
      ctx,
      // y: 1 file = 10px、基線は y=200。引数を記録し、canvas 実ピクセル指定
      // (value, 'y', true) で呼ばれたことをテスト側で固定できるようにする。
      valToPos: vi.fn((val: number) => 200 - val * 10),
    } as unknown as uPlot;
  }

  type ValToPosMock = { mock: { calls: unknown[][] } };
  const valToPosCalls = (u: uPlot): unknown[][] =>
    (u as unknown as { valToPos: ValToPosMock }).valToPos.mock.calls;

  it('builds one gradient per non-null bin, each from that bin top to the baseline, in order', () => {
    const ctx = fakeCtx();
    const plot = fakeFacetPlot([2, null, 5], ctx);
    const values = barFillValues(plot, 1);

    // 基線（0）と各非 null ビンの値はすべて canvas 実ピクセル座標で引く:
    // (value, 'y', true)。第3引数 true が落ちて CSS px になると勾配がずれる。
    // null ビンは valToPos を呼ばない。
    expect(valToPosCalls(plot)).toEqual([
      [0, 'y', true],
      [2, 'y', true],
      [5, 'y', true],
    ]);

    expect(ctx.createLinearGradient.mock.calls).toEqual([
      [0, 180, 0, 200],
      [0, 150, 0, 200],
    ]);
    // グラデーションはビンごとに別オブジェクトで、色は上端 0.62 → 基線 0.26。
    const gradients = ctx.createLinearGradient.mock.results.map((r) => r.value);
    expect(values[0]).toBe(gradients[0]);
    expect(values[2]).toBe(gradients[1]);
    expect(gradients[0].addColorStop.mock.calls).toEqual([
      [0, 'rgba(255,255,255,0.62)'],
      [1, 'rgba(255,255,255,0.26)'],
    ]);
    expect(values).toHaveLength(3);
    expect(values[1]).toBe('rgba(255,255,255,0.62)');
  });

  it('returns the flat bar-top ink for null bins without creating a gradient', () => {
    const ctx = fakeCtx();
    const values = barFillValues(fakeFacetPlot([null, null], ctx), 1);
    expect(values).toEqual(['rgba(255,255,255,0.62)', 'rgba(255,255,255,0.62)']);
    expect(ctx.createLinearGradient).not.toHaveBeenCalled();
  });

  it('returns the flat ink for every bin when there is no canvas context', () => {
    const values = barFillValues(fakeFacetPlot([3, 7], null), 1);
    expect(values).toEqual(['rgba(255,255,255,0.62)', 'rgba(255,255,255,0.62)']);
  });

  it('returns the flat ink for zero-file bins and keeps the array aligned with the data', () => {
    const ctx = fakeCtx();
    const values = barFillValues(fakeFacetPlot([0, 4], ctx), 1);
    expect(values).toHaveLength(2);
    expect(values[0]).toBe('rgba(255,255,255,0.62)');
    // 0 件ビンには同一点グラデーションを作らず、4 件ビンの分だけ作る。
    expect(ctx.createLinearGradient.mock.calls).toEqual([[0, 160, 0, 200]]);
    expect(values[1]).toBe(ctx.createLinearGradient.mock.results[0].value);
  });
});

function tooltipHarness(s: DisplayStats = stats, locale: 'ja' | 'en' = 'ja') {
  const plugin = buildDisplayCountOptions(s, 480, locale).plugins![0];
  const over = document.createElement('div');
  const cursor: { left: number | null | undefined } = { left: -1 };
  const u = {
    over,
    cursor,
    posToVal: (px: number) => px / 20,
    valToPos: (val: number) => val * 20,
  } as unknown as uPlot;
  asFn(plugin.hooks!.init)(u);
  const [highlight, tip] = Array.from(over.children) as HTMLDivElement[];
  const moveTo = (left: number | null | undefined) => {
    cursor.left = left;
    asFn(plugin.hooks!.setCursor)(u);
  };
  return { highlight, tip, moveTo };
}

describe('buildDisplayCountOptions tooltip (#67)', () => {
  it('starts hidden', () => {
    const { highlight, tip } = tooltipHarness();
    expect(highlight.style.display).toBe('none');
    expect(tip.style.display).toBe('none');
  });

  it('shows the count, file count and share for the hovered bar', () => {
    const { tip, moveTo } = tooltipHarness();
    moveTo(60); // count 3 → 5 files of 10
    expect(tip.style.display).toBe('block');
    expect(tip.textContent).toBe('3回表示5ファイル（50.0%）');
  });

  it('reports a gap slot (no bar) as 0 files', () => {
    const { tip, moveTo } = tooltipHarness();
    moveTo(40); // count 2 → no bin
    expect(tip.textContent).toBe('2回表示0ファイル（0.0%）');
  });

  it('highlights the whole slot around the hovered count', () => {
    const { highlight, moveTo } = tooltipHarness();
    moveTo(60);
    expect(highlight.style.display).toBe('block');
    expect(highlight.style.left).toBe('50px');
    expect(highlight.style.width).toBe('20px');
    expect(highlight.className).toContain('bg-white/5');
  });

  it('hides when the cursor leaves the plot', () => {
    const { tip, moveTo } = tooltipHarness();
    moveTo(60);
    moveTo(-1);
    expect(tip.style.display).toBe('none');
  });

  it('treats a missing cursor position as outside the plot', () => {
    const { tip, moveTo } = tooltipHarness();
    moveTo(60);
    moveTo(null);
    expect(tip.style.display).toBe('none');
  });

  it('hides for a slot beyond the padded x range', () => {
    const { tip, moveTo } = tooltipHarness();
    moveTo(60);
    moveTo(20 * 20); // count 20, far past the range
    expect(tip.style.display).toBe('none');
  });

  it('formats the tooltip numbers with the locale', () => {
    setLanguageSetting('en');
    const big: DisplayStats = {
      files: 20_000,
      min: 1,
      max: 1,
      mean: 1,
      bins: [{ count: 1, files: 12_345 }],
    };
    const { tip, moveTo } = tooltipHarness(big, 'en');
    moveTo(20);
    expect(tip.textContent).toBe('Shown 1x12,345 files (61.7%)');
  });
});
