// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { createRef } from 'react';
import type { OverlayUIHandle } from './OverlayUI';

// #59: tauri-plugin-shell の open() から tauri-plugin-opener の openUrl() への移行。
// 地図セルのクリックが正しい引数で openUrl を呼ぶことをピン留めする（GPS座標→URL整形の
// ロジック自体は OverlayUI 内にあるため、モックは openUrl の呼び出しだけを検証する）。
const openUrl = vi.fn();

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: (...args: unknown[]) => openUrl(...args),
}));

const openInExplorer = vi.fn();
const pickImage = vi.fn();
const excludeImage = vi.fn();
const undoExclude = vi.fn();
const deletePickedImage = vi.fn();

vi.mock('../lib/tauri', () => ({
  getTimeline: () =>
    Promise.resolve({
      total: 2,
      current: 0,
      items: [
        { index: 0, path: '/p/0.jpg', isVideo: true, excluded: false },
        { index: 1, path: '/p/1.jpg', isVideo: true, excluded: false },
      ],
    }),
  getThumbnail: () => Promise.resolve({ kind: 'video' }),
  undoExclude: (...args: unknown[]) => undoExclude(...args),
  deletePickedImage: (...args: unknown[]) => deletePickedImage(...args),
  openInExplorer: (...args: unknown[]) => openInExplorer(...args),
  pickImage: (...args: unknown[]) => pickImage(...args),
  excludeImage: (...args: unknown[]) => excludeImage(...args),
}));

import { OverlayUI } from './OverlayUI';
import type { ImageInfo } from '../types';
import { setLanguageSetting } from '../lib/i18n';

function makeImage(overrides: Partial<ImageInfo> = {}): ImageInfo {
  return {
    path: '/photos/a.jpg',
    optimizedPath: null,
    isVideo: false,
    width: 100,
    height: 100,
    fileSize: 1234,
    exif: null,
    displayCount: 0,
    lastDisplayed: null,
    ...overrides,
  };
}

const noop = () => {};
const requiredProps = {
  canGoBack: true,
  currentPosition: 1,
  totalImages: 10,
  progress: 0,
  progressDurationMs: 0,
  isPausedByUser: false,
  isIdle: false,
  onPrevious: noop,
  onNext: noop,
  onOpenPickTab: noop,
  onMouseEnter: noop,
  onMouseLeave: noop,
  onTogglePause: noop,
};

/** ファイル名は前半/後半の2要素に分かれるため、外側の data-overlay=filename を全文で引く。 */
function filenameEl(text: string): HTMLElement {
  return screen.getByText(
    (_, el) => el?.getAttribute('data-overlay') === 'filename' && el.textContent === text,
  );
}

function clickMapButton() {
  // 地図セルのボタン自体にはラベルが無いため、内側の img
  // （alt=t('locationMapAlt')、既定ロケールはja→'位置情報の地図'）から辿る。
  fireEvent.click(screen.getByAltText('位置情報の地図').closest('button')!);
}

beforeEach(() => {
  openUrl.mockReset();
  openUrl.mockResolvedValue(undefined);
  openInExplorer.mockReset();
  pickImage.mockReset();
  excludeImage.mockReset();
  undoExclude.mockReset();
  deletePickedImage.mockReset();
});

describe('OverlayUI exclude status message (#61レビューnit, #80)', () => {
  it('builds the "needs rescan" message from the structured backend result (pattern + needsRescan)', async () => {
    // #80: バックエンドは完成済み文言でなく構造化データ({pattern, needsRescan})を
    // 返す。フロント辞書側が文言を組み立てる（二重表示の再発防止も兼ねる）。
    excludeImage.mockResolvedValue({ pattern: '*.tmp', needsRescan: true });
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    fireEvent.click(screen.getByText('ファイルを除外'));

    await screen.findByText('除外パターン追加: *.tmp (変更を反映するには再スキャンしてください)');
  });
});

describe('OverlayUI exclude advances immediately (#65 問題5)', () => {
  it('calls onExcluded after a successful exclude so the caller can advance + refresh playlist info', async () => {
    excludeImage.mockResolvedValue({ pattern: '*.tmp', needsRescan: false });
    const onExcluded = vi.fn();
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} onExcluded={onExcluded} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    fireEvent.click(screen.getByText('ファイルを除外'));

    await screen.findByText('除外パターン追加: *.tmp');
    expect(onExcluded).toHaveBeenCalledTimes(1);
  });

  it('does NOT call onExcluded when the exclude request fails', async () => {
    excludeImage.mockRejectedValue(new Error('boom'));
    const onExcluded = vi.fn();
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} onExcluded={onExcluded} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    fireEvent.click(screen.getByText('ファイルを除外'));

    await screen.findByText('エラー: 除外失敗');
    expect(onExcluded).not.toHaveBeenCalled();
  });
});

// #66 問題2: 旧実装は「実際に再生中か(isPlaying)」を渡していたが、オーバーレイの
// ⏸/▶ボタンはオーバーレイにマウスオーバーしないと見えず、ホバー中はApp.tsx側で
// 常にisPlaying=falseへ自動一時停止するため、ボタンが見えている間は常に
// アイコンが▶(再生)のまま固定されて見える不具合があった。ユーザーが選んだ
// 一時停止状態(isPausedByUser)を独立して渡すことで、ホバーの影響を受けずに
// 正しいアイコン/ツールチップになることを固定する。
describe('OverlayUI pause/play icon reflects isPausedByUser, not the hover-derived isPlaying (#66 問題2)', () => {
  it('shows the Pause icon and "一時停止" tooltip when not paused by the user', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} isPausedByUser={false} />);

    expect(screen.getByTitle('一時停止')).toBeTruthy();
    expect(screen.queryByTitle('再生')).toBeNull();
  });

  it('shows the Play icon and "再生" tooltip when paused by the user', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} isPausedByUser={true} />);

    expect(screen.getByTitle('再生')).toBeTruthy();
    expect(screen.queryByTitle('一時停止')).toBeNull();
  });
});

describe('OverlayUI pick rejection message (#87)', () => {
  it('shows the localized message for a backend rejection code instead of a generic failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pickImage.mockRejectedValue('pathNotManaged');
    render(<OverlayUI image={makeImage()} {...requiredProps} />);
    fireEvent.click(screen.getByTitle('ピック（コピー）'));
    expect(
      await screen.findByText('このファイルはスライドショーの管理外のためコピーできません'),
    ).toBeTruthy();
  });
});

describe('OverlayUI open-in-file-manager rejection message (#92)', () => {
  it('shows a localized message when the backend rejects an unmanaged path', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    openInExplorer.mockRejectedValue('pathNotManaged');
    render(<OverlayUI image={makeImage()} {...requiredProps} />);
    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('ファイルマネージャーで開く'));
    expect(
      await screen.findByText('このファイルはスライドショーの管理外のためファイラで開けません'),
    ).toBeTruthy();
  });
});

describe('OverlayUI exclude rejection message (#92)', () => {
  it('shows the localized message when the backend rejects an unmanaged path', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    excludeImage.mockRejectedValue('pathNotManaged');
    render(<OverlayUI image={makeImage()} {...requiredProps} />);
    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    fireEvent.click(screen.getByText('ファイルを除外'));
    expect(
      await screen.findByText('このファイルはスライドショーの管理外のため除外できません'),
    ).toBeTruthy();
  });
});

describe('OverlayUI status message timers do not interfere with each other (#66 問題6)', () => {
  it('keeps a newly shown message visible for its own full duration even if triggered right after a previous one', async () => {
    // 完全に決定的な擬似タイマー（自動進行なし）で制御し、mockの解決に必要な
    // マイクロタスクのフラッシュだけ明示的に行う（実時間との結合による揺れを避ける）。
    vi.useFakeTimers();
    excludeImage.mockResolvedValue({ pattern: 'a.tmp', needsRescan: false });
    pickImage.mockResolvedValue('/picks/a.tmp');
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    // 1回目: 除外してステータスメッセージを表示する。
    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    await act(async () => {
      fireEvent.click(screen.getByText('ファイルを除外'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('除外パターン追加: a.tmp')).toBeTruthy();

    // 2.9秒後（1回目のタイマーが発火する直前）に2回目のピック操作で新しい
    // メッセージを表示する。旧実装は1回目のタイマー(あと0.1秒)がそのまま発火し、
    // 2回目のメッセージを即座に消してしまっていた。
    act(() => {
      vi.advanceTimersByTime(2900);
    });
    await act(async () => {
      fireEvent.click(screen.getByTitle('ピック（コピー）'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('コピー完了: /picks/a.tmp')).toBeTruthy();

    // 1回目のタイマーが本来発火していたはずの時刻(+0.2秒)を過ぎても、
    // 2回目のメッセージはまだ消えない（干渉していない証拠）。
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByText('コピー完了: /picks/a.tmp')).toBeTruthy();

    // 2回目のメッセージ自身の表示時間が経過すれば消える。ピック/除外は #78 で
    // 「取り消す」ボタン付きのトースト（6秒）になったため、残り5.8秒ぶん進める。
    act(() => {
      vi.advanceTimersByTime(5900);
    });
    expect(screen.queryByText('コピー完了: /picks/a.tmp')).toBeNull();

    vi.useRealTimers();
  });
});

// #66レビューmust4: `image.path.split('\\').pop() || image.path.split('/').pop()`は
// バックスラッシュが無いPOSIXパスだと「区切りが無いので元の文字列全体」を返して
// しまい、それが空でないため`||`の右辺（'/'区切り）に一切フォールバックしなかった
// （フルパスがそのままファイル名として表示される不具合）。
describe('OverlayUI fileName extraction handles POSIX paths (#66レビューmust4)', () => {
  it('shows only the basename, not the full path, for a POSIX-style path', () => {
    const image = makeImage({ path: '/photos/2024/summer/beach.jpg' });
    render(<OverlayUI image={image} {...requiredProps} />);

    expect(screen.getByText('beach.jpg')).toBeTruthy();
    expect(screen.queryByText('/photos/2024/summer/beach.jpg')).toBeNull();
  });

  it('still shows only the basename for a Windows-style backslash path', () => {
    const image = makeImage({ path: 'C:\\Users\\user\\Pictures\\beach.jpg' });
    render(<OverlayUI image={image} {...requiredProps} />);

    expect(screen.getByText('beach.jpg')).toBeTruthy();
  });
});

// #66レビューshould: 「…」メニュー・除外サブメニューにaria-haspopup/aria-expanded
// を付け、useKeyboardShortcuts.tsのグローバルESCハンドラがrefのisMenuOpen/closeMenuでメニューを
// 閉じられるようにする命令的API。
describe('OverlayUI "…" menu accessibility + imperative handle (#66レビューshould)', () => {
  it('exposes aria-haspopup/aria-expanded on the menu button, toggling with open state', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    const menuButton = screen.getByTitle('メニュー');
    expect(menuButton.getAttribute('aria-haspopup')).toBe('menu');
    expect(menuButton.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(menuButton);
    expect(menuButton.getAttribute('aria-expanded')).toBe('true');
  });

  it('ref.isMenuOpen()/closeMenu() reflect and control the "…" menu and exclude submenu', () => {
    const ref = createRef<OverlayUIHandle>();
    const image = makeImage();
    render(<OverlayUI ref={ref} image={image} {...requiredProps} />);

    expect(ref.current?.isMenuOpen()).toBe(false);

    fireEvent.click(screen.getByTitle('メニュー'));
    expect(ref.current?.isMenuOpen()).toBe(true);

    act(() => {
      ref.current?.closeMenu();
    });
    expect(ref.current?.isMenuOpen()).toBe(false);
    expect(screen.queryByText('ファイルマネージャーで開く')).toBeNull();
  });

  it('isMenuOpen() is also true while just the exclude submenu is open', () => {
    const ref = createRef<OverlayUIHandle>();
    const image = makeImage();
    render(<OverlayUI ref={ref} image={image} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    expect(ref.current?.isMenuOpen()).toBe(true);
  });
});

// #110: 除外サブメニューは親メニュー（操作バーの上に出る）の最下段の項目から
// 開くため、`top-0`（項目上端基準で下へ伸ばす）だと最後の項目が親メニューの
// 下＝画面外・操作バー上へはみ出した。`bottom-0`（下端基準で上へ伸ばす）が
// 正しい。jsdomは配置を計算しないのでクラスの回帰だけを見る（実矩形の検証は
// 実ブラウザe2e「#110」が担当）。
describe('OverlayUI exclude submenu opens upward, not below the parent menu (#110)', () => {
  it('anchors the submenu by its bottom edge (bottom-0), never top-0', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));

    const submenu = screen.getByText('撮影日付で除外').parentElement!;
    expect(submenu.classList.contains('right-full')).toBe(true);
    expect(submenu.classList.contains('bottom-0')).toBe(true);
    expect(submenu.classList.contains('top-0')).toBe(false);
    expect(submenu.children.length).toBe(3);
  });
});

// #66レビュー3巡目must: 背景幕(`fixed inset-0`)が操作バー（transformを持つ
// 祖先）の子孫だと、CSSの含有ブロックがバー自身に限定され、`inset-0`が画面
// 全体でなくバーの矩形にしかならない（写真をクリックしても閉じない回帰）。
// `createPortal`で`document.body`直下に出すことで解消した。jsdomはレイアウト
// の含有ブロック計算自体は行わないため、この単体テストでは「実際に
// document.bodyの直接の子として存在するか」という構造面だけを確認する
// （実際に画面全体をクリックして閉じることの確認は実ブラウザe2eが担当）。
describe('OverlayUI "…" menu backdrop is portaled to document.body (#66レビュー3巡目must)', () => {
  it('renders the click-to-close backdrop as a direct child of document.body, not nested inside the floating bar', () => {
    const image = makeImage();
    const { container } = render(<OverlayUI image={image} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));

    const backdrops = Array.from(document.body.children).filter(
      (el) => el.className === 'fixed inset-0 z-40',
    );
    expect(backdrops.length).toBe(1);
    // RTLがrenderしたコンテナ（コンポーネント自身のツリー）の外にある
    // ことも確認する（＝操作バーの祖先の内側ではない）。
    expect(container.contains(backdrops[0])).toBe(false);
  });

  it('closes the menu when the portaled backdrop is clicked', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    expect(screen.getByText('ファイルマネージャーで開く')).toBeTruthy();

    const backdrop = Array.from(document.body.children).find(
      (el) => el.className === 'fixed inset-0 z-40',
    )!;
    fireEvent.click(backdrop);

    expect(screen.queryByText('ファイルマネージャーで開く')).toBeNull();
  });
});

// #66レビューshould: idle中に一時停止していても手がかりを残すため、プログレス
// ラインはバー/ステータスメッセージとは独立して常時表示する（isIdleの影響を
// 受けない）。
describe('OverlayUI progress line fade rule (#66レビューshould→2巡目should1)', () => {
  // #66レビュー2巡目should1: 当初は「プログレスラインは常時表示（idleでも
  // フェードしない）」だったが、再生中にidleへ入ってもバーだけ消えて進捗線が
  // 動き続けているのは中途半端という指摘を受け、「再生中のidleはバーと同様に
  // フェードし、一時停止中のidleだけ手がかりとして残す」に変更した。
  it('fades the progress line on idle while playing (isPausedByUser=false)', () => {
    const image = makeImage();
    const { container } = render(
      <OverlayUI image={image} {...requiredProps} isIdle={true} isPausedByUser={false} />,
    );

    const progressLine = container.querySelector('.bottom-0');
    expect(progressLine).toBeTruthy();
    expect(progressLine?.className).toContain('opacity-0');
  });

  it('keeps the progress line visible on idle while paused (isPausedByUser=true)', () => {
    const image = makeImage();
    const { container } = render(
      <OverlayUI image={image} {...requiredProps} isIdle={true} isPausedByUser={true} />,
    );

    const progressLine = container.querySelector('.bottom-0');
    expect(progressLine).toBeTruthy();
    expect(progressLine?.className).not.toContain('opacity-0');
  });

  it('never fades the progress line while not idle, regardless of pause state', () => {
    const image = makeImage();
    const { container } = render(
      <OverlayUI image={image} {...requiredProps} isIdle={false} isPausedByUser={false} />,
    );

    const progressLine = container.querySelector('.bottom-0');
    expect(progressLine?.className).not.toContain('opacity-0');
  });

  it('puts opacity-0 on the bar/status wrapper when isIdle is true regardless of pause state', () => {
    const image = makeImage();
    const { container } = render(
      <OverlayUI image={image} {...requiredProps} isIdle={true} isPausedByUser={true} />,
    );

    const barPositionDiv = container.querySelector('[data-overlay="bar"]');
    const fadeWrapper = barPositionDiv?.parentElement;
    expect(fadeWrapper?.className).toContain('opacity-0');
  });
});

describe('OverlayUI floating bar suppresses focus-stealing on mouse click (#66レビュー2巡目must1案a)', () => {
  // jsdomはmousedown/clickだけでは要素にフォーカスを与えないため（実ブラウザ
  // と異なり.focus()を明示しない限りactiveElementは変化しない）、「フォーカス
  // が移らないこと」自体はここでは検証できない（実ブラウザe2eが担当）。ここでは
  // `onMouseDown`のpreventDefault()が実際に呼ばれているかを、イベントの
  // defaultPrevented（dispatchEventの戻り値がfalseになること）で直接確認する。
  it('calls preventDefault() on mousedown for a button inside the floating bar', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    const nextButton = screen.getByTitle('次へ (→)');
    const notCancelled = fireEvent.mouseDown(nextButton);
    expect(notCancelled).toBe(false);
  });
});

// #66レビュー3巡目nit: 2巡目はこのpreventDefaultをバーのコンテナ1箇所に
// 付けていたため、ファイル名テキストの上でのmousedown（ドラッグ選択の起点）
// まで巻き込んで無効化してしまっていた。各`<button>`要素にのみ付ける方式に
// 変更したことで、ボタン以外の要素（ファイル名テキスト等）へのmousedownは
// 通常通り（preventDefaultされない）であることを確認する。
describe('OverlayUI mousedown guard is scoped to buttons only, not the whole bar (#66レビュー3巡目nit)', () => {
  it('does not call preventDefault() on mousedown over the filename text (text stays selectable)', () => {
    const image = makeImage({ path: '/photos/selectable-name.jpg' });
    render(<OverlayUI image={image} {...requiredProps} />);

    const fileNameSpan = filenameEl('selectable-name.jpg');
    const notCancelled = fireEvent.mouseDown(fileNameSpan);
    expect(notCancelled).toBe(true);
  });

  // #66レビュー3巡目nit: mousedownでのpreventDefaultにより新しいボタンへは
  // フォーカスが移らない。そのままだと、Tabで別のボタンへ既に乗っていた
  // フォーカスが誰にもblurされず残り続け、idleでバーが消えなくなってしまう
  // （has-[:focus-visible]が真のまま）。同じバー内の別ボタンをマウスで
  // 押した時点で、その残留フォーカスをblurすることを固定する。
  it('blurs a different button that currently holds keyboard focus when another button is pressed with the mouse', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    const previousButton = screen.getByTitle('前へ (←)');
    const nextButton = screen.getByTitle('次へ (→)');
    previousButton.focus();
    expect(document.activeElement).toBe(previousButton);
    const blurSpy = vi.spyOn(previousButton, 'blur');

    fireEvent.mouseDown(nextButton);

    expect(blurSpy).toHaveBeenCalled();
  });

  it('does not blur the same button that is being pressed', () => {
    const image = makeImage();
    render(<OverlayUI image={image} {...requiredProps} />);

    const nextButton = screen.getByTitle('次へ (→)');
    nextButton.focus();
    const blurSpy = vi.spyOn(nextButton, 'blur');

    fireEvent.mouseDown(nextButton);

    expect(blurSpy).not.toHaveBeenCalled();
  });
});

describe('OverlayUI map button (openUrl)', () => {
  it('calls openUrl with a Google Maps URL built from positive GPS coordinates', async () => {
    const image = makeImage({
      exif: {
        dateTime: null,
        gpsLatitude: 35.6812,
        gpsLongitude: 139.7671,
        width: null,
        height: null,
      },
    });
    render(<OverlayUI image={image} {...requiredProps} />);

    clickMapButton();

    expect(openUrl).toHaveBeenCalledWith('https://www.google.com/maps?q=35.6812,139.7671');
  });

  it('calls openUrl with negative (southern/western hemisphere) coordinates verbatim', async () => {
    // 境界/文字種: 符号付き数値が URL 文字列にそのまま(エンコードなしで)埋め込まれる現在の
    // 仕様を固定する。
    const image = makeImage({
      exif: {
        dateTime: null,
        gpsLatitude: -33.8688,
        gpsLongitude: -151.2093,
        width: null,
        height: null,
      },
    });
    render(<OverlayUI image={image} {...requiredProps} />);

    clickMapButton();

    expect(openUrl).toHaveBeenCalledWith('https://www.google.com/maps?q=-33.8688,-151.2093');
  });

  it('does not render the map button (and never calls openUrl) when GPS is absent', () => {
    // 同値分割: exif はあるが GPS が無い（未設定機種・位置情報オフ）
    const image = makeImage({
      exif: {
        dateTime: '2024:01:01 12:00:00',
        gpsLatitude: null,
        gpsLongitude: null,
        width: null,
        height: null,
      },
    });
    render(<OverlayUI image={image} {...requiredProps} />);

    expect(screen.queryByAltText('位置情報の地図')).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
  });
});

// #145: 地図タイルは「設定ON かつ 操作バーが実際に見えている」間だけ取得する。
describe('OverlayUI map thumbnail privacy (#145)', () => {
  const gpsImage = () =>
    makeImage({
      exif: {
        dateTime: null,
        gpsLatitude: 35.6812,
        gpsLongitude: 139.7671,
        width: null,
        height: null,
      },
    });

  it('renders the OSM tile image with attribution while visible and enabled', () => {
    const { container } = render(<OverlayUI image={gpsImage()} {...requiredProps} />);
    const img = screen.getByAltText('位置情報の地図') as HTMLImageElement;
    expect(img.src).toMatch(/^https:\/\/tile\.openstreetmap\.org\/13\/\d+\/\d+\.png$/);
    expect(container.textContent).toContain('© OpenStreetMap contributors');
  });

  it('does not render the tile image (no fetch) while the bar is idle-hidden', () => {
    const { container } = render(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
    expect(screen.queryByAltText('位置情報の地図')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).not.toContain('OpenStreetMap');
  });

  it('starts fetching again when the bar becomes visible, and stops when it hides', () => {
    const { rerender } = render(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
    expect(screen.queryByAltText('位置情報の地図')).toBeNull();
    rerender(<OverlayUI image={gpsImage()} {...requiredProps} isIdle={false} />);
    expect(screen.getByAltText('位置情報の地図')).toBeTruthy();
    rerender(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
    expect(screen.queryByAltText('位置情報の地図')).toBeNull();
  });

  describe('keyboard focus inside an idle bar', () => {
    let matches: { mockRestore: () => void };
    beforeEach(() => {
      // jsdom は :focus-visible を評価できないため、キーボードフォーカス相当として真を返させる
      matches = vi.spyOn(Element.prototype, 'matches').mockReturnValue(true);
    });
    afterEach(() => matches.mockRestore());

    it('keeps fetching while the bar is visible through keyboard focus, and stops on blur', () => {
      render(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
      expect(screen.queryByAltText('位置情報の地図')).toBeNull();
      act(() => screen.getByLabelText('位置情報の地図').focus());
      expect(screen.getByAltText('位置情報の地図')).toBeTruthy();
      act(() => screen.getByLabelText('位置情報の地図').blur());
      expect(screen.queryByAltText('位置情報の地図')).toBeNull();
    });

    it('stays visible when focus moves to another element inside the bar', () => {
      render(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
      act(() => screen.getByLabelText('位置情報の地図').focus());
      act(() => screen.getByTitle('次へ (→)').focus());
      expect(screen.getByAltText('位置情報の地図')).toBeTruthy();
    });

    it('does not fetch for the next GPS image after the focused element was removed without blur', () => {
      const { rerender } = render(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
      act(() => screen.getByLabelText('位置情報の地図').focus());
      expect(screen.getByAltText('位置情報の地図')).toBeTruthy();
      // GPS なしの画像へ: フォーカス中の地図ボタンが DOM から消える（blur は発火しない想定）
      rerender(<OverlayUI image={makeImage()} {...requiredProps} isIdle />);
      expect(document.activeElement).toBe(document.body);
      // 次の GPS 画像でも、バーは隠れているので取得しない
      rerender(<OverlayUI image={gpsImage()} {...requiredProps} isIdle />);
      expect(screen.queryByAltText('位置情報の地図')).toBeNull();
    });
  });

  it('exposes the full attribution in the tooltip and screen-reader text', () => {
    const { container } = render(<OverlayUI image={gpsImage()} {...requiredProps} />);
    expect(screen.getByLabelText('位置情報の地図').getAttribute('title')).toContain(
      '© OpenStreetMap contributors',
    );
    expect(container.querySelector('.sr-only')?.textContent).toBe('© OpenStreetMap contributors');
  });

  it('does not render the tile image or attribution when the setting is off', () => {
    const { container } = render(
      <OverlayUI image={gpsImage()} {...requiredProps} showMapThumbnail={false} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).not.toContain('OpenStreetMap');
  });

  it('keeps the open-in-Google-Maps button when the thumbnail is off', () => {
    render(<OverlayUI image={gpsImage()} {...requiredProps} showMapThumbnail={false} />);
    fireEvent.click(screen.getByLabelText('位置情報の地図'));
    expect(openUrl).toHaveBeenCalledWith('https://www.google.com/maps?q=35.6812,139.7671');
  });
});

// #78: 除外/ピック直後の取り消しトースト。確認ダイアログは増やさず、直後の数秒だけ
// 「取り消す」を出す。
describe('OverlayUI undo toast (#78)', () => {
  const outcome = {
    pattern: '/photos/a.jpg',
    needsRescan: false,
    ruleType: 'glob',
    ruleAdded: true,
    removedPaths: ['/photos/a.jpg'],
  };

  async function excludeFile() {
    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    fireEvent.click(screen.getByText('ファイルを除外'));
    await screen.findByText('取り消す');
  }

  it('undoes an exclusion with the backend result and notifies the caller', async () => {
    excludeImage.mockResolvedValue(outcome);
    undoExclude.mockResolvedValue(undefined);
    const onExcludeUndone = vi.fn();
    render(<OverlayUI image={makeImage()} {...requiredProps} onExcludeUndone={onExcludeUndone} />);

    await excludeFile();
    fireEvent.click(screen.getByText('取り消す'));

    await screen.findByText('除外を取り消しました');
    expect(undoExclude).toHaveBeenCalledWith(outcome);
    expect(onExcludeUndone).toHaveBeenCalledTimes(1);
    // 取り消し後はボタンは消える（二重に押せない）
    expect(screen.queryByText('取り消す')).toBeNull();
  });

  it('undoes a pick by deleting only the copied file', async () => {
    pickImage.mockResolvedValue('/picks/a.jpg');
    deletePickedImage.mockResolvedValue(undefined);
    render(<OverlayUI image={makeImage()} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('ピック（コピー）'));
    await screen.findByText('コピー完了: /picks/a.jpg');
    fireEvent.click(screen.getByText('取り消す'));

    await screen.findByText('ピックを取り消しました');
    expect(deletePickedImage).toHaveBeenCalledWith('/picks/a.jpg');
  });

  it('shows an error message when the undo fails', async () => {
    excludeImage.mockResolvedValue(outcome);
    undoExclude.mockRejectedValue(new Error('boom'));
    const onExcludeUndone = vi.fn();
    render(<OverlayUI image={makeImage()} {...requiredProps} onExcludeUndone={onExcludeUndone} />);

    await excludeFile();
    fireEvent.click(screen.getByText('取り消す'));

    await screen.findByText('エラー: 取り消せませんでした');
    expect(onExcludeUndone).not.toHaveBeenCalled();
  });

  it('is not offered when the exclusion itself failed', async () => {
    excludeImage.mockRejectedValue(new Error('boom'));
    render(<OverlayUI image={makeImage()} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    fireEvent.click(screen.getByText('ファイルを除外'));
    await screen.findByText('エラー: 除外失敗');
    expect(screen.queryByText('取り消す')).toBeNull();
  });

  it('disappears by itself after a few seconds', async () => {
    vi.useFakeTimers();
    excludeImage.mockResolvedValue(outcome);
    render(<OverlayUI image={makeImage()} {...requiredProps} />);

    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    await act(async () => {
      fireEvent.click(screen.getByText('ファイルを除外'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('取り消す')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(5900);
    });
    expect(screen.getByText('取り消す')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText('取り消す')).toBeNull();
    vi.useRealTimers();
  });

  it('says nothing was undone when the exclusion added no rule and removed nothing', async () => {
    excludeImage.mockResolvedValue({ ...outcome, ruleAdded: false, removedPaths: [] });
    const onExcludeUndone = vi.fn();
    render(<OverlayUI image={makeImage()} {...requiredProps} onExcludeUndone={onExcludeUndone} />);

    await excludeFile();
    fireEvent.click(screen.getByText('取り消す'));

    await screen.findByText('戻すものはありませんでした');
    expect(screen.queryByText('除外を取り消しました')).toBeNull();
    expect(undoExclude).not.toHaveBeenCalled();
    expect(onExcludeUndone).not.toHaveBeenCalled();
  });

  async function showToastWithFakeTimers() {
    vi.useFakeTimers();
    excludeImage.mockResolvedValue(outcome);
    render(<OverlayUI image={makeImage()} {...requiredProps} />);
    fireEvent.click(screen.getByTitle('メニュー'));
    fireEvent.click(screen.getByText('除外'));
    await act(async () => {
      fireEvent.click(screen.getByText('ファイルを除外'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('取り消す')).toBeTruthy();
  }

  it('pauses the timer while hovered and resumes with the remaining time afterwards', async () => {
    await showToastWithFakeTimers();
    const toast = screen.getByRole('status');

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(screen.getByText('取り消す')).toBeTruthy();

    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(1900);
    });
    expect(screen.getByText('取り消す')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByText('取り消す')).toBeNull();
    vi.useRealTimers();
  });

  it('pauses the timer while the undo button has keyboard focus', async () => {
    await showToastWithFakeTimers();
    const button = screen.getByText('取り消す');

    act(() => {
      button.focus();
      vi.advanceTimersByTime(60000);
    });
    expect(screen.getByText('取り消す')).toBeTruthy();

    act(() => {
      button.blur();
      vi.advanceTimersByTime(6100);
    });
    expect(screen.queryByText('取り消す')).toBeNull();
    vi.useRealTimers();
  });

  it('stays clickable even when the overlay has faded out (idle), and survives the photo becoming null', async () => {
    excludeImage.mockResolvedValue(outcome);
    const { rerender } = render(
      <OverlayUI image={makeImage()} {...requiredProps} isIdle={false} />,
    );
    await excludeFile();

    // マウスを動かさず idle になっても、最後の1枚を除外して画像が無くなっても消えない。
    rerender(<OverlayUI image={null} {...requiredProps} isIdle={true} />);
    const button = screen.getByText('取り消す');
    let el: HTMLElement | null = button;
    while (el) {
      const style = window.getComputedStyle(el);
      expect(style.pointerEvents).not.toBe('none');
      expect(el.className).not.toMatch(/opacity-0/);
      el = el.parentElement;
    }
  });
});

// #113: 明るい写真の上でも読めるよう、操作バーの背景は不透明寄り(bg-black/75)にし、
// 撮影日・位置表示は text-white/60 以上にする。実効コントラスト比そのものは
// 実ブラウザ e2e（overlay contrast ...）が測る。ここでは退行しやすいクラス指定をピン留めする。
describe('OverlayUI bar keeps readable contrast over bright photos (#113)', () => {
  it('uses an opaque-enough bar background and no faint (/50) secondary text', () => {
    const image = makeImage({
      exif: {
        dateTime: '2024:05:01 12:00:00',
        gpsLatitude: null,
        gpsLongitude: null,
      } as ImageInfo['exif'],
    });
    render(<OverlayUI image={image} {...requiredProps} />);

    const dateEl = screen.getByText('2024年5月1日 12:00');
    const posEl = screen.getByText('1 / 10');
    const bar = dateEl.closest('.backdrop-blur-md')!;
    expect(bar.className).toContain('bg-black/75');
    expect(bar.className).not.toContain('bg-black/50');
    for (const el of [dateEl, posEl]) {
      expect(el.className).toContain('text-white/60');
      expect(el.className).not.toContain('text-white/50');
    }
  });
});

describe('OverlayUI progress hairline stays visible over bright photos (#113)', () => {
  it('uses a dark track and a bright fill instead of faint white-on-white', () => {
    const { container } = render(<OverlayUI image={makeImage()} {...requiredProps} />);
    const track = container.querySelector('.fixed.bottom-0.left-0.right-0')!;
    expect(track.className).toContain('bg-black/75');
    expect(track.className).not.toContain('bg-white/10');
    expect(track.firstElementChild!.className).toContain('bg-white/80');
  });
});

// #114: 撮影日のロケール整形と、ファイル名を優先的に確保するレイアウト。
// 実描画での可視幅（480〜3840）は実ブラウザ e2e（filename keeps ...）が測る。
// ここでは退行しやすいクラス指定（どれが縮み、どれが縮まないか）をピン留めする。
describe('OverlayUI captured date formatting (#114)', () => {
  const withExif = (dateTime: string | null) =>
    makeImage({
      exif: { dateTime, gpsLatitude: null, gpsLongitude: null, width: null, height: null },
    });

  afterEach(() => {
    setLanguageSetting('ja');
  });

  it('formats the date for ja (no raw ISO / T separator)', () => {
    render(<OverlayUI image={withExif('2023-08-15T12:34:56')} {...requiredProps} />);
    expect(screen.getByText('2023年8月15日 12:34')).toBeTruthy();
    expect(screen.queryByText(/T12:34/)).toBeNull();
  });

  it('formats the date for en', () => {
    setLanguageSetting('en');
    render(<OverlayUI image={withExif('2023:08:15 12:34:56')} {...requiredProps} />);
    expect(screen.getByText('Aug 15, 2023, 12:34 PM')).toBeTruthy();
  });

  it('shows only the date for a date-only value or midnight', () => {
    render(<OverlayUI image={withExif('2023-08-15 00:00:00')} {...requiredProps} />);
    expect(screen.getByText('2023年8月15日')).toBeTruthy();
  });

  it('renders no date (and no stray separator) for an unparsable value', () => {
    const { container } = render(
      <OverlayUI image={withExif('0000:00:00 00:00:00')} {...requiredProps} />,
    );
    expect(container.querySelector('[data-overlay="date"]')).toBeNull();
    // 区切り点は日付があるときだけ（位置表示の前に · が単独で残らない）
    expect(container.querySelector('[data-overlay="position"]')!.previousElementSibling).toBeNull();
  });

  it('puts the formatted date into the tooltip as well (it may be truncated on narrow bars)', () => {
    const { container } = render(
      <OverlayUI image={withExif('2023-08-15 12:34:56')} {...requiredProps} />,
    );
    expect(container.querySelector('div[title]')!.getAttribute('title')).toContain(
      '2023年8月15日 12:34',
    );
  });
});

describe('OverlayUI info cluster keeps the filename readable (#114)', () => {
  const gpsImage = (path: string) =>
    makeImage({
      path,
      exif: {
        dateTime: '2023-08-15 12:34:56',
        gpsLatitude: 35.6,
        gpsLongitude: 139.7,
        width: null,
        height: null,
      },
    });

  it('puts the filename on its own line so date/position cannot take its width', () => {
    const { container } = render(
      <OverlayUI
        image={gpsImage('/p/Family_Trip_Okinawa_2023_08_15_0815.jpg')}
        {...requiredProps}
      />,
    );
    const info = container.querySelector('div[title]')!;
    expect(info.className).toContain('flex-col');
    const name = info.querySelector('[data-overlay="filename"]')!;
    const meta = info.querySelector('[data-overlay="position"]')!.closest('.block')!;
    // ファイル名と、日付・位置の行は兄弟（別の行）
    expect(name.parentElement).toBe(info);
    expect(meta.parentElement).toBe(info);
    expect(name).not.toBe(meta);
  });

  it('shrinks only the date (position is the fixed part) and ellipsizes the filename head', () => {
    const { container } = render(
      <OverlayUI
        image={gpsImage('/p/Family_Trip_Okinawa_2023_08_15_0815.jpg')}
        {...requiredProps}
      />,
    );
    const date = container.querySelector<HTMLElement>('[data-overlay="date"]')!;
    const pos = container.querySelector('[data-overlay="position"]')!;
    expect(date.className).toContain('text-ellipsis');
    expect(date.className).toContain('overflow-hidden');
    expect(date.style.maxWidth).toContain('var(--fw');
    // 位置は data-fixed（縮まない側）の中
    expect(pos.closest('[data-fixed]')).not.toBeNull();
    const name = container.querySelector('[data-overlay="filename"]')!;
    const [head, tail] = Array.from(name.children) as HTMLElement[];
    expect(head.className).toContain('text-ellipsis');
    expect(head.style.maxWidth).toContain('var(--fw');
    expect(tail.hasAttribute('data-fixed')).toBe(true);
    expect(head.textContent! + tail.textContent!).toBe('Family_Trip_Okinawa_2023_08_15_0815.jpg');
    expect(tail.textContent).toBe('0815.jpg');
  });

  // レビュー M1: flex/grid/block の子要素は選択・コピーのシリアライズで改行が入る。
  // ファイル名・撮影日・位置の行の中身はインライン(inline-block 含む)だけで組む。
  // （実ブラウザで selection.toString() === ファイル名 になることは e2e が検証する。）
  it('builds each line from inline pieces only, so a selection never gets a newline inside the name (#116)', () => {
    const { container } = render(
      <OverlayUI
        image={gpsImage('/p/Family_Trip_Okinawa_2023_08_15_0815.jpg')}
        {...requiredProps}
      />,
    );
    const rows = [
      container.querySelector('[data-overlay="filename"]')!,
      container.querySelector('[data-overlay="position"]')!.closest('.block')!,
    ];
    for (const row of rows) {
      for (const el of Array.from(row.querySelectorAll('*'))) {
        const classes = el.className.toString().split(/\s+/);
        for (const bad of ['flex', 'inline-flex', 'grid', 'block', 'table', 'flex-col']) {
          expect(classes, el.outerHTML).not.toContain(bad);
        }
      }
    }
  });

  it('gives screen readers the whole filename in one piece (aria-label) and hides the visual halves', () => {
    const { container } = render(
      <OverlayUI
        image={gpsImage('/p/Family_Trip_Okinawa_2023_08_15_0815.jpg')}
        {...requiredProps}
      />,
    );
    const name = container.querySelector('[data-overlay="filename"]')!;
    expect(name.getAttribute('aria-label')).toBe('Family_Trip_Okinawa_2023_08_15_0815.jpg');
    for (const half of Array.from(name.children)) {
      expect(half.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('does not split an RTL filename (dir=auto, no tail)', () => {
    const rtl = 'שלום_עולם_תמונה_ארוכה_מאוד_2023.jpg';
    const { container } = render(<OverlayUI image={gpsImage('/p/' + rtl)} {...requiredProps} />);
    const name = container.querySelector('[data-overlay="filename"]')!;
    expect(name.children).toHaveLength(1);
    expect(name.children[0].getAttribute('dir')).toBe('auto');
    expect(name.textContent).toBe(rtl);
  });

  it('keeps the colours (#113) and select-text (#116) on the info cluster', () => {
    const { container } = render(<OverlayUI image={gpsImage('/p/a.jpg')} {...requiredProps} />);
    const info = container.querySelector('div[title]')!;
    expect(info.className).toContain('select-text');
    expect(container.querySelector('[data-overlay="filename"]')!.className).toContain(
      'text-white/75',
    );
    expect(container.querySelector('[data-overlay="date"]')!.className).toContain('text-white/60');
    expect(container.querySelector('[data-overlay="position"]')!.className).toContain(
      'text-white/60',
    );
  });

  it('widens the bar with the screen (max-w scales with vw) instead of a fixed 576px', () => {
    const { container } = render(<OverlayUI image={makeImage()} {...requiredProps} />);
    const bar = container.querySelector('[data-overlay="bar"]')!;
    expect(bar.className).toContain('max-w-[max(36rem,40vw)]');
    expect(bar.className).not.toContain('max-w-xl');
  });
});

describe('OverlayUI filmstrip tab order (#183)', () => {
  it('places the strip after the control bar so the bar is reached first', async () => {
    const { container } = render(
      <OverlayUI image={makeImage()} {...requiredProps} isIdle={false} onJump={vi.fn()} />,
    );
    const strip = await screen.findByRole('group', { name: /サムネイル|thumbnails/i });
    const bar = container.querySelector('[data-overlay="bar"]')!;
    expect(bar.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
