// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import { setLanguageSetting } from '../../lib/i18n/store';

// #80: GraphSectionはuPlotでチャートを描画する。src/test/setup.tsに追加した
// `window.matchMedia`スタブが無いとuPlotのモジュール読み込み自体が例外を投げる
// （import時にdevicePixelRatio監視のため呼ばれるため）。jsdomは実canvasを持たない
// （`canvas`パッケージ未導入）ため`getContext('2d')`はnullで、jsdomがコンソールに
// "Not implemented" を出すが例外にはならず、legend等のDOM要素は生成される
// （uPlotはlegendをcanvas描画でなくDOM要素で構築するため）。
const getDisplayStats = vi.fn();
const resetAllDisplayCounts = vi.fn();
vi.mock('../../lib/tauri', () => ({
  getDisplayStats: (...args: unknown[]) => getDisplayStats(...args),
  resetAllDisplayCounts: (...args: unknown[]) => resetAllDisplayCounts(...args),
}));

import { ConfirmDialogHost } from '../ConfirmDialog';
import { GraphSection } from './GraphSection';

beforeEach(() => {
  getDisplayStats.mockReset();
  resetAllDisplayCounts.mockReset();
});

describe('GraphSection i18n (#80)', () => {
  it('renders translated labels (title, chart summary, badge, reset button) in the default (ja) locale', async () => {
    getDisplayStats.mockResolvedValue({
      files: 2,
      min: 1,
      max: 2,
      mean: 1.5,
      bins: [
        { count: 1, files: 1 },
        { count: 2, files: 1 },
      ],
    });

    const { container } = render(<GraphSection />);

    await waitFor(() => {
      expect(screen.getByText('画像ごとの表示回数')).toBeTruthy();
    });
    // #66レビューmust5: uPlotの構築は上のタイトル描画とは別のeffectで起きるため、
    // タイトルが見えた直後の同期チェックだとCIで稀に間に合わずflakyだった
    // （実ブラウザ差ではなくレンダー完了タイミングの問題）。waitForに入れて待つ。
    // #67: 単一系列なので凡例は出さない。チャートのラベルは role=img の
    // aria-label（翻訳済み）で確認する。
    await waitFor(() => {
      expect(container.querySelector('.u-over')).not.toBeNull();
    });
    expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      '表示回数の分布グラフ。2ファイル、最少1回、最多2回、平均1.5回',
    );
    expect(screen.getByText('均等（差は1回以内）')).toBeTruthy();
    expect(screen.getByText('表示回数をリセット')).toBeTruthy();
  });

  it('shows the translated "no stats" message when there is no display data yet', async () => {
    getDisplayStats.mockResolvedValue({ files: 0, min: 0, max: 0, mean: 0, bins: [] });

    render(<GraphSection />);

    await waitFor(() => {
      expect(screen.getByText('データがありません。スキャンを実行してください。')).toBeTruthy();
    });
  });

  // #80実装コメント（GraphSection.tsx）: `t`自体は同一関数参照でuseTの再レンダー
  // トリガーにしかならないため、チャート再構築effectを言語切替に追従させるには
  // `locale`自体を依存配列に含める必要がある、と明記されている。ここでは実際に
  // ロケールを切り替え、Reactコンポーネントツリー（title/ボタン等）だけでなく
  // uPlot自身が再構築されチャートのlegendラベルも追従することを固定する
  // （`locale`を依存配列から外すと本テストは落ちることを確認済み）。
  it('rebuilds the uPlot chart when the locale changes without remounting', async () => {
    getDisplayStats.mockResolvedValue({
      files: 2,
      min: 1,
      max: 2,
      mean: 1.5,
      bins: [
        { count: 1, files: 1 },
        { count: 2, files: 1 },
      ],
    });

    const { container } = render(<GraphSection />);
    const plotRoot = () => container.querySelector('.u-over');
    const chartLabel = () => container.querySelector('[role="img"]')?.getAttribute('aria-label');

    await waitFor(() => {
      expect(plotRoot()).not.toBeNull();
    });
    const before = plotRoot();
    expect(chartLabel()).toContain('表示回数の分布グラフ');

    act(() => {
      setLanguageSetting('en');
    });

    await waitFor(() => {
      expect(chartLabel()).toContain('Display count distribution chart');
    });
    // uPlot自身が作り直されている（canvas上の軸ラベル・平均ラベルは再構築でしか
    // 翻訳に追従できない）。旧インスタンスのDOMとは別ノードになる。
    expect(plotRoot()).not.toBeNull();
    expect(plotRoot()).not.toBe(before);
    expect(screen.getByText('Display Count per Image')).toBeTruthy();
    expect(screen.getByText('Reset Display Counts')).toBeTruthy();
  });

  it('flags a wide spread instead of the "even" badge and lists every bin in the table view (#67)', async () => {
    getDisplayStats.mockResolvedValue({
      files: 10,
      min: 0,
      max: 5,
      mean: 2.2,
      bins: [
        { count: 0, files: 2 },
        { count: 2, files: 6 },
        { count: 5, files: 2 },
      ],
    });

    const { container } = render(<GraphSection />);

    await waitFor(() => {
      expect(screen.getByTestId('fairness-badge').textContent).toBe('最多と最少の差 5回');
    });
    expect(screen.queryByText('均等（差は1回以内）')).toBeNull();
    // 行の中身は「回数 / ファイル数 / 割合」の連結（2回・6ファイル・60.0%）。棒のある3ビンだけが表の行になる（隙間の 1,3,4 回は行にしない）。
    const rows = container.querySelectorAll('tbody tr');
    expect(rows.length).toBe(3);
    expect(rows[1].textContent).toBe('2660.0%');
  });
});

// #67: 均等バッジの境界（EVEN_SPREAD_MAX = 1）。差が 0/1 なら「均等」、2 から差を示す。
describe('GraphSection fairness badge boundary (#67)', () => {
  const stats = (min: number, max: number) => ({
    files: 4,
    min,
    max,
    mean: (min + max) / 2,
    bins:
      min === max
        ? [{ count: min, files: 4 }]
        : [
            { count: min, files: 2 },
            { count: max, files: 2 },
          ],
  });
  const load = (min: number, max: number) => {
    getDisplayStats.mockResolvedValue(stats(min, max));
    render(<GraphSection />);
  };

  it('treats a single bin (spread 0) as even', async () => {
    load(3, 3);
    await waitFor(() => {
      expect(screen.getByTestId('fairness-badge').textContent).toBe('均等（差は1回以内）');
    });
  });

  it('treats a spread of exactly 1 as even', async () => {
    load(2, 3);
    await waitFor(() => {
      expect(screen.getByTestId('fairness-badge').textContent).toBe('均等（差は1回以内）');
    });
  });

  it('reports the gap once the spread reaches 2', async () => {
    load(2, 4);
    await waitFor(() => {
      expect(screen.getByTestId('fairness-badge').textContent).toBe('最多と最少の差 2回');
    });
  });

  it('draws the check icon only for the even badge', async () => {
    load(2, 3);
    await waitFor(() => {
      expect(screen.getByTestId('fairness-badge').querySelector('svg')).not.toBeNull();
    });
  });

  it('draws no check icon for the spread badge', async () => {
    load(2, 4);
    await waitFor(() => {
      expect(screen.getByTestId('fairness-badge').textContent).toBe('最多と最少の差 2回');
    });
    expect(screen.getByTestId('fairness-badge').querySelector('svg')).toBeNull();
  });
});

describe('GraphSection summary cards and table (#67)', () => {
  it('derives viewed/total from the histogram (total = files, viewed = files minus the 0-count bin), plus the rounded mean and min-max range', async () => {
    getDisplayStats.mockResolvedValue({
      files: 1234,
      min: 0,
      max: 3,
      mean: 0.66,
      bins: [
        { count: 0, files: 1231 },
        { count: 1, files: 2 },
        { count: 3, files: 1 },
      ],
    });

    const { container } = render(<GraphSection />);

    await waitFor(() => {
      expect(screen.getByText('表示済み')).toBeTruthy();
    });
    const text = container.textContent ?? '';
    expect(text).toContain('3 / 1,234');
    // ヘアライン幅と同じ割合（3 / 1,234 = 0.2%）が数値でも併記される。
    expect(text).toContain('0.2%');
    expect(text).toContain('0.7');
    expect(text).toContain('0–3');
  });

  it('shows 0 viewed when every file is in the 0-count bin, and full when there is no 0-count bin', async () => {
    getDisplayStats.mockResolvedValueOnce({
      files: 5,
      min: 0,
      max: 0,
      mean: 0,
      bins: [{ count: 0, files: 5 }],
    });
    const { container, unmount } = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());
    expect(container.textContent).toContain('0 / 5');
    unmount();

    getDisplayStats.mockResolvedValueOnce({
      files: 5,
      min: 2,
      max: 2,
      mean: 2,
      bins: [{ count: 2, files: 5 }],
    });
    const second = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());
    expect(second.container.textContent).toContain('5 / 5');
  });

  it('derives the displayed-of-total summary from the get_display_stats histogram alone', async () => {
    getDisplayStats.mockResolvedValue({
      files: 2,
      min: 1,
      max: 1,
      mean: 1,
      bins: [{ count: 1, files: 2 }],
    });
    render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());
    expect(getDisplayStats).toHaveBeenCalledTimes(1);
  });

  it('shows a 100% row for a single-bin table', async () => {
    getDisplayStats.mockResolvedValue({
      files: 5,
      min: 2,
      max: 2,
      mean: 2,
      bins: [{ count: 2, files: 5 }],
    });

    const { container } = render(<GraphSection />);

    await waitFor(() => {
      expect(container.querySelectorAll('tbody tr').length).toBe(1);
    });
    expect(container.querySelector('tbody tr')!.textContent).toBe('25100.0%');
  });

  it('shows the "no data" message and no chart when files is 0 (even if the playlist has members elsewhere)', async () => {
    getDisplayStats.mockResolvedValue({ files: 0, min: 0, max: 0, mean: 0, bins: [] });

    const { container } = render(<GraphSection />);

    await waitFor(() => {
      expect(screen.getByText('データがありません。スキャンを実行してください。')).toBeTruthy();
    });
    expect(container.querySelector('.u-over')).toBeNull();
    expect(screen.queryByTestId('fairness-badge')).toBeNull();
  });

  it('shows a load error with retry, distinct from the "no data" state, when loading fails (#115)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    getDisplayStats.mockRejectedValueOnce(new Error('db locked'));

    render(<GraphSection />);

    await waitFor(() => {
      expect(screen.getByTestId('stats-load-error')).toBeTruthy();
    });
    expect(screen.getByText('読み込みに失敗しました')).toBeTruthy();
    expect(screen.queryByText('データがありません。スキャンを実行してください。')).toBeNull();
    expect(spy).toHaveBeenCalled();

    // 再試行で空のデータが返れば、今度は本当に空の状態として表示される
    getDisplayStats.mockResolvedValue({ files: 0, min: 0, max: 0, mean: 0, bins: [] });
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    await waitFor(() => {
      expect(screen.getByText('データがありません。スキャンを実行してください。')).toBeTruthy();
    });
    expect(screen.queryByTestId('stats-load-error')).toBeNull();
    spy.mockRestore();
  });
});

// 統計タイルの割合併記とヘアライン、面の階梯（#67 の軽量化）。
// 表にも % が並ぶため、割合の固定は必ず最初のタイル内にスコープする。
describe('GraphSection summary tile percentage and surfaces', () => {
  const partialStats = {
    files: 1234,
    min: 0,
    max: 3,
    mean: 0.66,
    bins: [
      { count: 0, files: 1231 },
      { count: 1, files: 2 },
      { count: 3, files: 1 },
    ],
  };

  const firstTile = (container: HTMLElement): HTMLElement => {
    const tile = container.querySelector('.grid')?.firstElementChild as HTMLElement | null;
    expect(tile).not.toBeNull();
    return tile!;
  };

  const percentSpan = (tile: HTMLElement): HTMLElement => {
    const span = Array.from(tile.querySelectorAll('span')).find((s) =>
      s.textContent?.trim().endsWith('%'),
    );
    expect(span).toBeTruthy();
    return span!;
  };

  const hairlineFill = (tile: HTMLElement): HTMLElement => {
    const track = Array.from(tile.querySelectorAll('div')).find((d) =>
      d.className.includes('bg-white/8'),
    );
    expect(track).toBeTruthy();
    return track!.firstElementChild as HTMLElement;
  };

  it('shows the viewed percentage as text and uses the same value for the hairline width', async () => {
    getDisplayStats.mockResolvedValue(partialStats);
    const { container } = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());

    const tile = firstTile(container);
    expect(percentSpan(tile).textContent?.trim()).toBe('0.2%');
    expect(hairlineFill(tile).style.width).toBe('0.2%');
  });

  it('shows 0.0% with a 0% hairline when nothing was viewed, and 100.0% with a 100% hairline when every file was viewed', async () => {
    getDisplayStats.mockResolvedValueOnce({
      files: 5,
      min: 0,
      max: 0,
      mean: 0,
      bins: [{ count: 0, files: 5 }],
    });
    const first = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());
    const zeroTile = firstTile(first.container);
    expect(percentSpan(zeroTile).textContent?.trim()).toBe('0.0%');
    expect(hairlineFill(zeroTile).style.width).toBe('0%');
    first.unmount();

    getDisplayStats.mockResolvedValueOnce({
      files: 5,
      min: 2,
      max: 2,
      mean: 2,
      bins: [{ count: 2, files: 5 }],
    });
    const second = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());
    const fullTile = firstTile(second.container);
    expect(percentSpan(fullTile).textContent?.trim()).toBe('100.0%');
    expect(hairlineFill(fullTile).style.width).toBe('100%');
  });

  it('renders the percentage with one fraction digit in the en locale too', async () => {
    setLanguageSetting('en');
    getDisplayStats.mockResolvedValue(partialStats);
    const { container } = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('Shown at least once')).toBeTruthy());

    expect(percentSpan(firstTile(container)).textContent?.trim()).toBe('0.2%');
  });

  it('renders an integer percentage with a trailing .0', async () => {
    getDisplayStats.mockResolvedValue({
      files: 1000,
      min: 0,
      max: 1,
      mean: 0.73,
      bins: [
        { count: 0, files: 270 },
        { count: 1, files: 730 },
      ],
    });
    const { container } = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());

    const tile = firstTile(container);
    expect(percentSpan(tile).textContent?.trim()).toBe('73.0%');
    expect(hairlineFill(tile).style.width).toBe('73%');
  });

  it('uses the lightened surfaces for the tiles, chart panel, badge and hairline', async () => {
    getDisplayStats.mockResolvedValue(partialStats);
    const { container } = render(<GraphSection />);
    await waitFor(() => expect(screen.getByText('表示済み')).toBeTruthy());

    const tiles = Array.from(container.querySelector('.grid')!.children) as HTMLElement[];
    expect(tiles).toHaveLength(3);
    for (const tile of tiles) {
      expect(tile.className).toContain('bg-black/20');
      expect(tile.className).not.toContain('bg-black/40');
    }

    const panel = container.querySelector('[role="img"]')!.parentElement as HTMLElement;
    expect(panel.className).toContain('bg-black/20');
    expect(panel.className).not.toContain('bg-black/40');

    const badge = screen.getByTestId('fairness-badge');
    expect(badge.className).toContain('bg-white/5');
    expect(badge.className).not.toContain('bg-white/10');

    const tile = firstTile(container);
    const track = Array.from(tile.querySelectorAll('div')).find((d) =>
      d.className.includes('bg-white/8'),
    )!;
    expect(track.className).toContain('bg-white/8');
    expect(hairlineFill(tile).className).toContain('bg-white/50');
    expect(percentSpan(tile).className).toContain('text-white/50');
  });
});

describe('GraphSection reset flow (#67)', () => {
  const stats = {
    files: 2,
    min: 1,
    max: 2,
    mean: 1.5,
    bins: [
      { count: 1, files: 1 },
      { count: 2, files: 1 },
    ],
  };

  it('does not reset or reload when the confirmation is cancelled', async () => {
    getDisplayStats.mockResolvedValue(stats);

    render(
      <>
        <GraphSection />
        <ConfirmDialogHost />
      </>,
    );
    await waitFor(() => expect(screen.getByText('表示回数をリセット')).toBeTruthy());
    fireEvent.click(screen.getByText('表示回数をリセット'));

    expect(screen.getByRole('alertdialog').textContent).toContain(
      'すべての画像の表示回数をリセットしますか？',
    );
    fireEvent.click(within(screen.getByRole('alertdialog')).getByText('キャンセル'));
    await act(async () => {});
    expect(resetAllDisplayCounts).not.toHaveBeenCalled();
    expect(getDisplayStats).toHaveBeenCalledTimes(1);
  });

  it('resets and then reloads the stats: the real backend still returns every playlist member, all in the 0-count bin', async () => {
    getDisplayStats.mockResolvedValueOnce(stats).mockResolvedValueOnce({
      files: 2,
      min: 0,
      max: 0,
      mean: 0,
      bins: [{ count: 0, files: 2 }],
    });
    resetAllDisplayCounts.mockResolvedValue(undefined);

    const { container } = render(
      <>
        <GraphSection />
        <ConfirmDialogHost />
      </>,
    );
    await waitFor(() => expect(screen.getByText('表示回数をリセット')).toBeTruthy());
    fireEvent.click(screen.getByText('表示回数をリセット'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByText('表示回数をリセット'));

    // 「データがありません」ではなく、0回の単一棒（全員 0 回 = 均等）が出る。
    await waitFor(() => {
      expect(container.querySelector('tbody tr')!.textContent).toBe('02100.0%');
    });
    expect(container.querySelectorAll('tbody tr').length).toBe(1);
    expect(screen.getByTestId('fairness-badge').textContent).toBe('均等（差は1回以内）');
    expect(container.textContent).toContain('0 / 2');
    // uPlot のチャートは表の描画とは別の passive effect で後から作られる（reload は loading を
    // 挟むため、その間隔が広がる）。表の行が出た時点でチャートがあるとは限らないので待つ。
    await waitFor(() => expect(container.querySelector('.u-over')).not.toBeNull());
    expect(screen.queryByText('データがありません。スキャンを実行してください。')).toBeNull();
    expect(resetAllDisplayCounts).toHaveBeenCalledTimes(1);
    expect(getDisplayStats).toHaveBeenCalledTimes(2);
  });
});
