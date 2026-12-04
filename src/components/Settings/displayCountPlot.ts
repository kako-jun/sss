import uPlot from 'uplot';
import type { DisplayStats } from '../../types';
import { t, type Locale } from '../../lib/i18n';
import {
  chartXRange,
  chartYRange,
  formatCompact,
  integerTicks,
  percentOf,
} from '../../lib/displayCountChart';

/**
 * 統計タブの「表示回数の分布」ヒストグラム（uPlot）のオプション組み立て（#67）。
 *
 * DESIGN.md「Charts」節のとおり、色は白の不透明度だけで表す（アクセント色なし。
 * 主役は写真でありグラフではない）。単一系列なので凡例は出さず、タイトルが系列名を
 * 兼ねる。値は棒の上のツールチップ、平均は破線＋直接ラベルで示す。
 */

export const CHART_HEIGHT = 200;

const INK = {
  /** 軸の数字・軸ラベル。黒背景に対して 4.5:1 を超える不透明度（DESIGN.md のコントラスト下限）。 */
  text: 'rgba(255,255,255,0.55)',
  /** Y 方向の罫線（0 / 中間 / 最大の3本だけ）。あくまで下地。 */
  grid: 'rgba(255,255,255,0.05)',
  /** 基線（0 の線）。罫線より一段強くして軸として読ませる。uPlot の grid は全線同色なので重ね描きで上げる。 */
  baseline: 'rgba(255,255,255,0.14)',
  /** 棒のグラデーション上端（データ端）。 */
  barTop: 'rgba(255,255,255,0.62)',
  /** 棒のグラデーション下端（基線側）。 */
  barBottom: 'rgba(255,255,255,0.26)',
  /** 棒のデータ端に引く 1px のエッジ線。面が軽くなっても値の位置はここで読む。 */
  barEdge: 'rgba(255,255,255,0.85)',
  meanLine: 'rgba(255,255,255,0.55)',
  meanText: 'rgba(255,255,255,0.75)',
} as const;

const FONT_FAMILY = 'Inter, system-ui, sans-serif';
const FONT = `11px ${FONT_FAMILY}`;

/** 棒の幅（スロット幅に対する比率 / 最大 CSS px）。 */
const BAR_SIZE: [number, number] = [0.52, 56];
/** 棒の角丸（先端, 基線）。基線側は丸めない（データ端だけ丸める）。 */
const BAR_RADIUS: [number, number] = [0.5, 0];
/** 1 件でも存在するビンが埋もれないよう保証する棒の最小高さ（デバイス非依存の CSS px）。 */
const MIN_BAR_PX = 2;

/** 棒1本分の縦グラデーション（データ端 0.62 → 基線 0.26）。座標は canvas 実ピクセル。 */
function barGradient(u: uPlot, topY: number, baseY: number): CanvasGradient {
  const gradient = u.ctx.createLinearGradient(0, topY, 0, baseY);
  gradient.addColorStop(0, INK.barTop);
  gradient.addColorStop(1, INK.barBottom);
  return gradient;
}

/**
 * 棒ごとの塗り（uPlot bars ビルダーの disp.fill）。棒ごとに「その棒の上端 → 基線」の
 * グラデーションを作ることで、全棒が同じ 0.62 → 0.26 の勾配を持つ（プロット全体で
 * 1本のグラデーションを共有すると短い棒ほど暗く沈んでしまう）。
 * 型定義上の facet 値は string | number | boolean のみだが、実行時は Map のキーとして
 * そのまま ctx.fillStyle に渡されるため CanvasGradient が使える。
 */
const barFillFacet = {
  unit: 3, // BarsPathBuilderFacetUnit.Color
  values: (u: uPlot, seriesIdx: number) => {
    const data = u.data[seriesIdx] as readonly (number | null)[];
    const baseY = u.valToPos(0, 'y', true);
    return data.map((files) => {
      if (files == null || !u.ctx) return INK.barTop;
      return barGradient(u, u.valToPos(files, 'y', true), baseY);
    });
  },
} as unknown as uPlot.Series.BarsPathBuilderFacet;

/** 平均値の破線と直接ラベル、基線、棒のエッジ線、極小ビンの最小高さマーカーを canvas に重ね描きする。 */
function drawOverlay(u: uPlot, stats: DisplayStats, locale: Locale): void {
  const ctx = u.ctx;
  if (!ctx) return; // jsdom（canvas 無し）
  const r = uPlot.pxRatio;
  const { left, top, width, height } = u.bbox;
  const baseY = u.valToPos(0, 'y', true);

  ctx.save();

  // 基線: grid（0.05）の上に 0.14 で引き直し、軸として読ませる。
  ctx.strokeStyle = INK.baseline;
  ctx.lineWidth = Math.max(1, Math.round(r));
  ctx.beginPath();
  ctx.moveTo(left, baseY);
  ctx.lineTo(left + width, baseY);
  ctx.stroke();

  // 極小ビン: 線形スケールのまま高さ 1px 未満に潰れる棒に「存在する」印を付ける。
  const slot = u.valToPos(1, 'x', true) - u.valToPos(0, 'x', true);
  const barW = Math.min(slot * BAR_SIZE[0], BAR_SIZE[1] * r);
  for (const bin of stats.bins) {
    if (bin.files <= 0) continue;
    if (baseY - u.valToPos(bin.files, 'y', true) >= MIN_BAR_PX * r) continue;
    const cx = u.valToPos(bin.count, 'x', true);
    ctx.fillStyle = barGradient(u, baseY - MIN_BAR_PX * r, baseY);
    ctx.fillRect(cx - barW / 2, baseY - MIN_BAR_PX * r, barW, MIN_BAR_PX * r);
  }

  // データ端のエッジ線: 角丸（半径 = 棒幅の半分）で頂点付近はほぼ平らになるため、
  // 頂点の真下に棒幅の半分だけの短い 1px 線を引く（全幅に引くと角丸の外へはみ出す）。
  ctx.strokeStyle = INK.barEdge;
  ctx.lineWidth = r;
  ctx.beginPath();
  for (const bin of stats.bins) {
    if (bin.files <= 0) continue;
    const topY = Math.min(u.valToPos(bin.files, 'y', true), baseY - MIN_BAR_PX * r);
    const cx = u.valToPos(bin.count, 'x', true);
    ctx.moveTo(cx - barW / 4, topY + r / 2);
    ctx.lineTo(cx + barW / 4, topY + r / 2);
  }
  ctx.stroke();

  // 平均: 破線 + 直接ラベル（プロット上端の余白に置く）。
  const mx = Math.round(u.valToPos(stats.mean, 'x', true));
  ctx.strokeStyle = INK.meanLine;
  ctx.lineWidth = Math.max(1, Math.round(r));
  ctx.setLineDash([3 * r, 4 * r]);
  ctx.beginPath();
  ctx.moveTo(mx, top - 4 * r);
  ctx.lineTo(mx, top + height);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.font = `${Math.round(11 * r)}px ${FONT_FAMILY}`;
  ctx.fillStyle = INK.meanText;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  const label = t('chartMeanLabel', {
    value: stats.mean.toLocaleString(locale, { maximumFractionDigits: 1 }),
  });
  const half = ctx.measureText(label).width / 2;
  const cx = Math.min(Math.max(mx, left + half), left + width - half);
  ctx.fillText(label, cx, top - 9 * r);

  ctx.restore();
}

/** ホバー時の棒ハイライト + ツールチップ（HTML。canvas 描画でなく DOM なのでコントラスト・フォントが素直）。 */
function tooltipPlugin(stats: DisplayStats, locale: Locale): uPlot.Plugin {
  const filesByCount = new Map(stats.bins.map((bin) => [bin.count, bin.files]));
  let highlight: HTMLDivElement;
  let tip: HTMLDivElement;
  let timesLine: HTMLDivElement;
  let filesLine: HTMLDivElement;

  const hide = () => {
    highlight.style.display = 'none';
    tip.style.display = 'none';
  };

  return {
    hooks: {
      init: (u) => {
        highlight = document.createElement('div');
        highlight.className = 'pointer-events-none absolute top-0 bottom-0 rounded-none bg-white/5';
        tip = document.createElement('div');
        tip.className =
          'pointer-events-none absolute top-1.5 z-10 whitespace-nowrap rounded-lg bg-black/90 px-2.5 py-1.5 text-xs shadow-2xl backdrop-blur-md';
        timesLine = document.createElement('div');
        timesLine.className = 'text-white/80';
        filesLine = document.createElement('div');
        filesLine.className = 'font-mono text-white/70';
        tip.append(timesLine, filesLine);
        u.over.append(highlight, tip);
        hide();
      },
      setCursor: (u) => {
        const cursorLeft = u.cursor.left ?? -1;
        if (cursorLeft < 0) {
          hide();
          return;
        }
        const count = Math.round(u.posToVal(cursorLeft, 'x'));
        const [lo, hi] = chartXRange(stats.min, stats.max);
        if (count < 0 || count < lo || count > hi) {
          hide();
          return;
        }
        // 棒の無い整数スロットは「0 ファイル」として示す（隙間も情報）。
        const files = filesByCount.get(count) ?? 0;
        timesLine.textContent = t('chartTooltipTimes', { count });
        filesLine.textContent = t('chartTooltipFiles', {
          files: files.toLocaleString(locale),
          percent: percentOf(files, stats.files).toLocaleString(locale, {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
          }),
        });

        const slotLeft = u.valToPos(count - 0.5, 'x');
        highlight.style.left = `${slotLeft}px`;
        highlight.style.width = `${u.valToPos(count + 0.5, 'x') - slotLeft}px`;
        highlight.style.display = 'block';

        tip.style.display = 'block';
        const half = tip.offsetWidth / 2;
        const center = Math.min(
          Math.max(u.valToPos(count, 'x'), half),
          Math.max(half, u.over.clientWidth - half),
        );
        tip.style.left = `${center - half}px`;
      },
    },
  };
}

export function buildDisplayCountOptions(
  stats: DisplayStats,
  width: number,
  locale: Locale,
): uPlot.Options {
  const [xLo, xHi] = chartXRange(stats.min, stats.max);
  const maxFiles = stats.bins.reduce((acc, bin) => Math.max(acc, bin.files), 0);

  return {
    width,
    height: CHART_HEIGHT,
    // 上端に平均ラベルを置く余白。
    padding: [20, 8, 0, 0],
    legend: { show: false },
    cursor: { x: false, y: false, points: { show: false }, drag: { x: false, y: false } },
    scales: {
      x: { time: false, range: () => [xLo, xHi] },
      y: { range: () => chartYRange(maxFiles) },
    },
    series: [
      { label: t('axisDisplayCount') },
      {
        label: t('seriesFileCount'),
        fill: INK.barTop,
        stroke: INK.barTop,
        width: 0,
        points: { show: false },
        paths: uPlot.paths.bars!({
          size: BAR_SIZE,
          radius: BAR_RADIUS,
          disp: { fill: barFillFacet },
        }),
      },
    ],
    axes: [
      {
        label: t('axisDisplayCount'),
        stroke: INK.text,
        font: FONT,
        labelFont: FONT,
        labelSize: 18,
        gap: 6,
        grid: { show: false },
        ticks: { show: false },
        splits: (_u, _axisIdx, min, max) => integerTicks(min, max),
        values: (_u, splits) => splits.map((v) => String(v)),
      },
      {
        // Y 軸タイトルは出さない（グラフタイトルが系列名を兼ねる）。目盛りは
        // 0 / 中間 / 最大の3本だけに絞り、罫線もその3本だけになる。ファイル数なので
        // 中間値は整数に丸める（中間が端と重なる狭い範囲では2本になる。
        // min === max の退化範囲では重複を避けて1本だけにする）。
        stroke: INK.text,
        font: FONT,
        gap: 6,
        grid: { stroke: INK.grid, width: 1 },
        ticks: { show: false },
        splits: (_u, _axisIdx, min, max) => {
          if (min === max) return [min];
          const mid = Math.round((min + max) / 2);
          return mid > min && mid < max ? [min, mid, max] : [min, max];
        },
        values: (_u, splits) => splits.map((v) => formatCompact(v, locale)),
      },
    ],
    hooks: {
      draw: [(u) => drawOverlay(u, stats, locale)],
    },
    plugins: [tooltipPlugin(stats, locale)],
  };
}
