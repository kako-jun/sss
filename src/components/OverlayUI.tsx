import {
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  HandGrab,
  Ban,
  MapPin,
  Pause,
  Play,
  Ellipsis,
} from 'lucide-react';
import type { ImageInfo } from '../types';
import {
  openInExplorer,
  pickImage,
  excludeImage,
  undoExclude,
  deletePickedImage,
} from '../lib/tauri';
import {
  useState,
  useMemo,
  useRef,
  useEffect,
  useCallback,
  useImperativeHandle,
  forwardRef,
} from 'react';
import { createPortal } from 'react-dom';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useT, useLocale } from '../lib/i18n';
import { formatCapturedDate } from '../lib/formatCapturedDate';
import { splitFileName, isRtlName } from '../lib/fileNameParts';
import { useFixedWidthVar } from '../hooks/useFixedWidthVar';
import { Filmstrip } from './Filmstrip';
import {
  resolveExcludeErrorMessage,
  resolveOpenInExplorerErrorMessage,
  resolvePickErrorMessage,
} from '../lib/i18n/errors';
import { idleFadeClassName } from '../constants';
import { createButtonFocusGuard, isFocusVisible } from '../lib/keyboardShortcuts';

interface OverlayUIProps {
  image: ImageInfo | null;
  canGoBack: boolean;
  currentPosition: number;
  totalImages: number;
  progress: number; // 0-100のプログレス値（アンカー%。durationが0ならこの位置で静止）
  /**
   * `progress` からのCSS transition時間(ms)。0なら即座にその位置へ固定表示する
   * （一時停止/新規メディア読込直後）、>0なら「アンカー→100%」への遷移をブラウザに
   * 補間させる（#65 問題6: 60fpsのJSポーリングを撤去し、setState回数を削る）。
   */
  progressDurationMs: number;
  /**
   * ユーザーが明示的に一時停止したか（#66 問題2）。旧実装は「実際に再生中かどうか
   * (isPlaying)」を渡していたが、`isPlaying` はオーバーレイにマウスオーバー中は
   * 常にfalse（App.tsx側で自動一時停止するため）になる。オーバーレイの
   * ⏸/▶ボタンはオーバーレイにホバーしないと見えない位置にあるため、
   * 「ボタンが見えている間は常にisPlaying=false」となり、アイコンが常に▶に
   * 固定されて見える不具合があった。ユーザーが選んだ意思（トグル前の状態）を
   * 独立して渡すことで、ホバーによる自動一時停止と混同しないようにする。
   */
  isPausedByUser: boolean;
  /**
   * idle（マウス非操作）中かどうか（#66レビューshould）。フローティングバーと
   * ステータスメッセージはこれに連動してフェードするが、写真下端のプログレス
   * ラインは常時表示する（idle中に一時停止していても、何かが動いている/止まって
   * いることが分かる最低限の手がかりを残すため）。
   */
  isIdle: boolean;
  /**
   * 地図サムネイルを出すか（#145。設定 `map_thumbnail_enabled`、既定ON）。オフのときは
   * OpenStreetMap へ一切接続しない。
   */
  showMapThumbnail?: boolean;
  onPrevious: () => void;
  onNext: () => void;
  /**
   * `viaMouse`: ピック一覧タブを開いた操作がマウスクリックだったか
   * （`event.detail > 0`）。App.tsx側のuseFocusTrap呼び出しへ伝わり、
   * マウスで開いた場合は設定モーダルの閉じるボタンにフォーカスリングを
   * 出さないようにする（#66レビュー3巡目should）。
   */
  onOpenPickTab: (viaMouse: boolean) => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onTogglePause: () => void;
  /**
   * 除外が成功した後に呼ぶ（#65 問題5: 除外後も除外画像を表示し続け、
   * 位置/総数が古いままになる不具合の修正）。呼び出し側で「次へ進む」と
   * 「プレイリスト情報の再取得」の両方を行う想定。
   */
  onExcluded?: () => void;
  /** 画像が切り替わるたびに増える番号（サムネイル列の取り直しに使う、#183） */
  displayToken?: number;
  /** サムネイル列で選んだ画像へ飛ぶ（#183） */
  /** #183: サムネイル列のキーボードフォーカスの有無。 */
  onStripFocusChange?: (focused: boolean) => void;
  onJump?: (index: number, path: string) => Promise<void> | void;
  /**
   * 除外の取り消しが成功した後に呼ぶ（#78）。プレイリストへ画像が戻ったので、
   * 位置/総数の再取得や、除外で空になっていた場合の表示再開を呼び出し側が行う。
   */
  onExcludeUndone?: () => void;
}

/** OpenStreetMap のタイル利用条件が求める帰属表示（#145）。 */
const OSM_ATTRIBUTION = '© OpenStreetMap contributors';

/** 除外/ピック直後に「取り消す」を出しておく時間（#78）。 */
const UNDO_TOAST_MS = 6000;

/** 取り消しトーストの状態。`onUndo` は完了時に表示する文言を返す。 */
interface UndoToast {
  message: string;
  onUndo: () => Promise<string>;
}

/**
 * `hooks/useKeyboardShortcuts.ts`のグローバルESCハンドラが、オーバーレイの「…」メニュー（または
 * その中の除外サブメニュー）が開いている時はそれを閉じるだけにするための
 * 命令的API（#66レビューshould）。OverlayUIはApp.tsxから見て「開いている」
 * こと自体をReact状態としては公開していない（ローカルUI状態のため）ので、
 * refを介した最小限のインターフェースにする。
 */
export interface OverlayUIHandle {
  isMenuOpen: () => boolean;
  closeMenu: () => void;
}

// #66 視覚刷新: DESIGN.md「Buttons — Icon (Overlay)」トークン。既定から十分な
// コントラストを持たせ（旧text-white/30〜40は暗すぎた）、hoverでさらに強調する。
const ICON_BTN =
  'rounded-lg transition-colors text-white/60 hover:text-white/90 hover:bg-white/10 focus-visible:text-white/90';
const ICON_BTN_DISABLED = 'text-white/20 cursor-not-allowed';

export const OverlayUI = forwardRef<OverlayUIHandle, OverlayUIProps>(function OverlayUI(
  {
    image,
    canGoBack,
    currentPosition,
    totalImages,
    progress,
    progressDurationMs,
    isPausedByUser,
    isIdle,
    showMapThumbnail = true,
    onPrevious,
    onNext,
    onOpenPickTab,
    onMouseEnter,
    onMouseLeave,
    onTogglePause,
    onExcluded,
    displayToken = 0,
    onJump,
    onStripFocusChange,
    onExcludeUndone,
  },
  ref,
) {
  const [isOpeningDirectory, setIsOpeningDirectory] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showExcludeSubmenu, setShowExcludeSubmenu] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const statusTimeoutRef = useRef<number | undefined>(undefined);
  // #78: 除外/ピック直後の取り消しトースト。状態表示（statusMessage）と同じ位置に
  // 出るが、idleフェードの外側に置く（マウスを動かさず数秒経ってもボタンが消えて
  // 押せなくならないように）。直近の1件だけ取り消せる。
  const [undoToast, setUndoToast] = useState<UndoToast | null>(null);
  const undoTimeoutRef = useRef<number | undefined>(undefined);
  // トーストの残り時間。ホバー中・フォーカス中は進行を止め、離れたら残りから再開する
  // （キーボード利用者が「取り消す」に着く前に消えないように）。
  const undoRemainingRef = useRef(UNDO_TOAST_MS);
  const undoStartedAtRef = useRef(0);
  const undoHoverRef = useRef(false);
  const undoFocusRef = useRef(false);
  const [isUndoing, setIsUndoing] = useState(false);
  // 取り消し完了時のコールバックは、トースト生成時点のクロージャでなく常に最新の
  // ものを呼ぶ（App側の currentImage 等が除外の間に変わっているため）。
  const onExcludeUndoneRef = useRef(onExcludeUndone);
  onExcludeUndoneRef.current = onExcludeUndone;
  const t = useT();
  const locale = useLocale();
  // #66レビュー3巡目nit: 操作バー内の各ボタンへ個別に付ける
  // onMouseDownガード（コンテナ一括ではなくボタン単位にすることで、
  // ファイル名テキストのドラッグ選択を妨げないようにする）。
  const barContainerRef = useRef<HTMLDivElement>(null);
  // #114: 情報クラスタの1行目（ファイル名）と2行目（撮影日 · 位置）。後半の実測幅を CSS 変数へ渡す。
  const nameRowRef = useRef<HTMLElement>(null);
  const metaRowRef = useRef<HTMLElement>(null);
  const guardButtonMouseDown = useMemo(() => createButtonFocusGuard(barContainerRef), []);

  // #66レビューshould: hooks/useKeyboardShortcuts.tsのグローバルESCハンドラが「…」メニュー（または
  // 除外サブメニュー）を閉じられるようにする命令的API。
  useImperativeHandle(
    ref,
    () => ({
      isMenuOpen: () => showMoreMenu || showExcludeSubmenu,
      closeMenu: () => {
        setShowMoreMenu(false);
        setShowExcludeSubmenu(false);
      },
    }),
    [showMoreMenu, showExcludeSubmenu],
  );

  // #66 問題6: 複数の操作（ピック/除外等）が短時間に連続すると、先に張った
  // setTimeoutが後から表示した新しいメッセージを消してしまう（＝タイマーが
  // 干渉する）不具合があった。常に「直前のタイマーを破棄してから新しく張る」
  // ことで、表示中のメッセージが常にその表示から3秒後に消えることを保証する。
  const showStatusMessage = useCallback((message: string) => {
    if (statusTimeoutRef.current !== undefined) {
      window.clearTimeout(statusTimeoutRef.current);
    }
    setStatusMessage(message);
    statusTimeoutRef.current = window.setTimeout(() => {
      statusTimeoutRef.current = undefined;
      setStatusMessage('');
    }, 3000);
  }, []);

  const clearUndoToast = useCallback(() => {
    if (undoTimeoutRef.current !== undefined) {
      window.clearTimeout(undoTimeoutRef.current);
      undoTimeoutRef.current = undefined;
    }
    undoHoverRef.current = false;
    undoFocusRef.current = false;
    setUndoToast(null);
  }, []);

  const startUndoTimer = useCallback((ms: number) => {
    if (undoTimeoutRef.current !== undefined) window.clearTimeout(undoTimeoutRef.current);
    undoRemainingRef.current = ms;
    undoStartedAtRef.current = Date.now();
    undoTimeoutRef.current = window.setTimeout(() => {
      undoTimeoutRef.current = undefined;
      undoHoverRef.current = false;
      undoFocusRef.current = false;
      setUndoToast(null);
    }, ms);
  }, []);

  // ホバー/フォーカスの状態に合わせてタイマーを止める・再開する。
  const syncUndoTimer = useCallback(() => {
    const hold = undoHoverRef.current || undoFocusRef.current;
    if (hold && undoTimeoutRef.current !== undefined) {
      window.clearTimeout(undoTimeoutRef.current);
      undoTimeoutRef.current = undefined;
      undoRemainingRef.current = Math.max(
        0,
        undoRemainingRef.current - (Date.now() - undoStartedAtRef.current),
      );
    } else if (!hold && undoTimeoutRef.current === undefined) {
      startUndoTimer(undoRemainingRef.current);
    }
  }, [startUndoTimer]);

  // 状態メッセージの代わりに、取り消しボタン付きのトーストを数秒だけ出す（#78）。
  const showUndoToast = useCallback(
    (message: string, onUndo: () => Promise<string>) => {
      if (statusTimeoutRef.current !== undefined) {
        window.clearTimeout(statusTimeoutRef.current);
        statusTimeoutRef.current = undefined;
      }
      setStatusMessage('');
      undoHoverRef.current = false;
      undoFocusRef.current = false;
      setUndoToast({ message, onUndo });
      startUndoTimer(UNDO_TOAST_MS);
    },
    [startUndoTimer],
  );

  const handleUndo = async () => {
    if (!undoToast || isUndoing) return;
    const { onUndo } = undoToast;
    clearUndoToast();
    setIsUndoing(true);
    try {
      showStatusMessage(await onUndo());
    } catch (err) {
      console.error('Failed to undo:', err);
      showStatusMessage(t('undoFailed'));
    } finally {
      setIsUndoing(false);
    }
  };

  useEffect(() => {
    return () => {
      if (statusTimeoutRef.current !== undefined) {
        window.clearTimeout(statusTimeoutRef.current);
      }
      if (undoTimeoutRef.current !== undefined) {
        window.clearTimeout(undoTimeoutRef.current);
      }
    };
  }, []);

  const handleOpenDirectory = async () => {
    if (!image) return;

    try {
      setIsOpeningDirectory(true);
      await openInExplorer(image.path);
    } catch (err) {
      console.error('Failed to open directory:', err);
      showStatusMessage(resolveOpenInExplorerErrorMessage(String(err)));
    } finally {
      setIsOpeningDirectory(false);
      setShowMoreMenu(false);
    }
  };

  const handlePick = async () => {
    if (!image) return;

    try {
      const destPath = await pickImage(image.path);
      // #78: コピーしたファイルだけを消す（ピック先フォルダ内の検証はバックエンド側）。
      showUndoToast(t('pickCopyDone', { path: destPath }), async () => {
        await deletePickedImage(destPath);
        return t('undoPickDone');
      });
    } catch (err) {
      console.error('Failed to share image:', err);
      showStatusMessage(resolvePickErrorMessage(String(err)));
    }
    setShowMoreMenu(false);
  };

  const handleExclude = async (type: 'date' | 'file' | 'directory') => {
    if (!image) return;

    try {
      // #80: excludeImage は構造化データ（pattern/needsRescan）を返す。文言は
      // フロント辞書側で組み立てる（旧実装はバックエンドが組み立て済みの日本語
      // 文字列をそのまま表示しており、言語切替に追従できなかった）。
      const outcome = await excludeImage(image.path, type);
      const { pattern, needsRescan } = outcome;
      // #78: 除外ルールの削除と、即座に外した画像の未再生区間への復帰を1操作で戻す。
      showUndoToast(
        needsRescan
          ? t('excludeAddedNeedsRescan', { pattern })
          : t('excludeAddedFile', { pattern }),
        async () => {
          // ルールが元からあり（新規追加でない）、即座に外した画像も無い除外は、
          // 取り消しても戻るものが無い。「取り消しました」と偽らない。
          if (!outcome.ruleAdded && outcome.removedPaths.length === 0) {
            return t('undoExcludeNothing');
          }
          await undoExclude(outcome);
          onExcludeUndoneRef.current?.();
          return t('undoExcludeDone');
        },
      );
      // #65 問題5: 除外した画像を表示し続けず、即座に次へ進んでプレイリスト
      // 情報（位置/総数）も最新化する。
      onExcluded?.();
    } catch (err) {
      console.error('Failed to exclude image:', err);
      showStatusMessage(resolveExcludeErrorMessage(String(err)));
    }
    setShowExcludeSubmenu(false);
    setShowMoreMenu(false);
  };

  const handleMoreMenuBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      setShowMoreMenu(false);
      setShowExcludeSubmenu(false);
    }
  };

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // #66レビューmust4: `split('\\').pop()`はバックスラッシュが無いPOSIXパスでは
  // 「区切りが無いので元の文字列全体」を返してしまい、それが空でないため`||`の
  // 右辺（'/'区切り）に一切フォールバックしなかった（フルパスがそのままファイル名
  // として表示される不具合）。バックスラッシュ・スラッシュのどちらでも1回で
  // 区切れるよう正規表現に統一する。
  const fileName = image ? (image.path.split(/[\\/]/).pop() ?? '') : '';

  const hasGps =
    image?.exif != null && image.exif.gpsLatitude !== null && image.exif.gpsLongitude !== null;

  // #114: 撮影日はロケール整形する（ja「2023年8月15日 12:34」/ en「Aug 15, 2023, 12:34 PM」）。
  // 解釈できない値は空文字で、日付は出さない。
  const capturedDate = formatCapturedDate(image?.exif?.dateTime, locale);
  // #114: ファイル名は前半だけが縮み、拡張子と末尾数文字は常に見える（中間省略）。
  const fileNameParts = splitFileName(fileName);
  const fileNameRtl = isRtlName(fileName);
  const positionText = `${currentPosition.toLocaleString()} / ${totalImages.toLocaleString()}`;
  useFixedWidthVar(nameRowRef, [fileNameParts.tail]);
  useFixedWidthVar(metaRowRef, [capturedDate, positionText]);

  // #145: タイルは「設定がON」かつ「操作バーが実際に見えている（idleでフェードしていない）」間
  // だけ取得する。opacity 0 のまま img を残すと見えないのに接続し続けるので、URL を作らず
  // img ごとアンマウントする。
  // バー自体は idle でも、キーボードの :focus-visible がバー内にある間は CSS
  // （IDLE_FADE_BASE の has-[:focus-visible]）で見え続ける。その実態に合わせて取得も続ける。
  // フォーカスの有無は状態に持たず、描画のたびに DOM から導出する（フォーカス中の要素が
  // blur なしで DOM から消えても、次の描画で false に戻り、非表示のバーで取得し続けない）。
  // 再描画のきっかけは idle/画像の変化と、下の focus/blur で進める `focusTick`。
  const [, setFocusTick] = useState(0);
  const active = typeof document === 'undefined' ? null : document.activeElement;
  const barKeyboardFocused =
    !!active && !!barContainerRef.current?.contains(active) && isFocusVisible(active);
  const mapVisible = showMapThumbnail && (!isIdle || barKeyboardFocused);
  // #183: サムネイル列は、バーか列にキーボードのフォーカスがある間も取得する。
  const overlayKeyboardFocused =
    barKeyboardFocused ||
    (!!active && !!active.closest('[data-overlay="filmstrip"]') && isFocusVisible(active));
  const tileUrl = useMemo(() => {
    if (!mapVisible || !hasGps || !image?.exif?.gpsLatitude || !image?.exif?.gpsLongitude)
      return null;
    const lat = image.exif.gpsLatitude;
    const lon = image.exif.gpsLongitude;
    const zoom = 13;
    const x = Math.floor(((lon + 180) / 360) * Math.pow(2, zoom));
    const y = Math.floor(
      ((1 -
        Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) /
        2) *
        Math.pow(2, zoom),
    );
    return `https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`;
  }, [mapVisible, hasGps, image?.exif?.gpsLatitude, image?.exif?.gpsLongitude]);

  // #78: 取り消しトースト。除外の結果プレイリストが空になり `image` が null に
  // なっても（最後の1枚を除外した直後）取り消せるよう、画像の有無に依存させない。
  const undoToastNode = undoToast && (
    <div
      role="status"
      onMouseEnter={() => {
        undoHoverRef.current = true;
        syncUndoTimer();
      }}
      onMouseLeave={() => {
        undoHoverRef.current = false;
        syncUndoTimer();
      }}
      onFocus={() => {
        undoFocusRef.current = true;
        syncUndoTimer();
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) return;
        undoFocusRef.current = false;
        syncUndoTimer();
      }}
      className="fixed bottom-40 [@media(max-height:360px)]:bottom-20 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-black/80 backdrop-blur-sm text-white/70 text-xs pl-4 pr-2 py-1.5 rounded-full border border-white/10 max-w-[90vw]"
    >
      <span className="truncate min-w-0" title={undoToast.message}>
        {undoToast.message}
      </span>
      <button
        onClick={handleUndo}
        onMouseDown={(e) => e.preventDefault()}
        className="shrink-0 px-3 py-1 rounded-full bg-white/10 hover:bg-white/20 text-white/90 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/60"
      >
        {t('undoButton')}
      </button>
    </div>
  );

  if (!image) return undoToastNode ?? null;

  // #66 視覚刷新: 見えなくても困らない情報（ファイルサイズ・表示回数・最終表示日時・
  // フルパス）は、本文としては出さずファイル名のtitleツールチップにまとめる
  // （「情報が無いものは出さない」の裏返しで「常に要るわけではない情報は本文を
  // 圧迫しない」。ファイルマネージャーで開けば結局フルパス自体は分かるため、
  // ここでの主目的はホバー時の確認用）。
  const infoTooltip = [
    image.path,
    capturedDate || null,
    formatFileSize(image.fileSize),
    t('displayCountTooltip', { count: image.displayCount }),
    image.lastDisplayed ? t('lastDisplayedTooltip', { when: image.lastDisplayed }) : null,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <>
      {/* プログレスライン（写真下端の極細線）。#66視覚刷新: フローティングバーの
          最大幅に制約されず常に画面幅いっぱいに表示するため、バーとは独立した
          要素にした。#65 問題6: 60fpsのJS setIntervalポーリングを廃止し、CSS
          transition(transform scaleX)にブラウザ側の補間を任せる。
          #66レビュー2巡目should1: 再生中にidleへ入った場合はバー同様にフェード
          する（進行しているのに操作バーだけ消えて進捗線だけ残るのは中途半端）。
          一時停止中にidleへ入った場合だけは、フェードさせずに残す（進捗が動いて
          いないこと自体が「止まっている」手がかりになる。idleFadeClassNameは
          「今フェードして隠すべきか」のboolean一つだけを見るヘルパーなので、
          バーとは別の条件（isIdle && !isPausedByUser）を渡して使い回す）。 */}
      <div
        className={`fixed bottom-0 left-0 right-0 h-0.5 bg-black/75 overflow-hidden z-40 ${idleFadeClassName(isIdle && !isPausedByUser)}`}
      >
        <div
          className="h-full w-full bg-white/80 origin-left"
          style={{
            transform: `scaleX(${Math.max(0, Math.min(100, progress)) / 100})`,
            transition:
              progressDurationMs > 0 ? `transform ${progressDurationMs}ms linear` : 'none',
          }}
        />
      </div>

      {undoToastNode}

      {/* ステータスメッセージ・フローティングの操作バー。idleでフェードする
          （#66レビューshould: プログレスラインの一時停止中の扱いは上で独立
          させている。こちらは再生中/一時停止中のどちらでも、idleになれば
          常にフェードする）。 */}
      <div className={idleFadeClassName(isIdle)}>
        {/* ステータスメッセージ（フローティングバーの上に表示）。#66レビューnit:
            長いパス（ピック完了メッセージ等）が狭い画面幅からはみ出さないよう
            max-w-[90vw]+truncateを付ける。 */}
        {statusMessage && (
          <div
            className="fixed bottom-40 [@media(max-height:360px)]:bottom-20 left-1/2 -translate-x-1/2 z-50 bg-black/80 backdrop-blur-sm text-white/70 text-xs px-4 py-2 rounded-full border border-white/10 whitespace-nowrap max-w-[90vw] truncate"
            title={statusMessage}
          >
            {statusMessage}
          </div>
        )}

        {/* フローティングの操作バー。#66視覚刷新: 画面幅いっぱいの2段グリッドバーを
            やめ、下中央に浮かぶ角丸のコンパクトなガラス調バー1本にした
            （DESIGN.md「Floating Control Bar」）。左=情報、中央=主要操作、
            右=副次操作の3クラスタ構成。
            #66レビュー2巡目must1（案a・メイン決定）: 実ブラウザではマウス
            クリックでボタンにフォーカスが残り、その後の何らかのキー押下で
            `:focus-visible`が真に反転してしまう（Chromiumの仕様。押されたキー
            自体が「キーボード操作があった」証拠になるため）ことが実機で確認
            された。個々のキー（Space等）だけ特別扱いする対症療法では別のキー
            （矢印キー等）で同じ穴が再現するため、根本的に「マウスクリックでは
            そもそもフォーカスを取らせない」方針に変更した
            （macOSのWKWebViewの既定挙動と同じ）。
            #66レビュー3巡目nit: 当初はこの`mousedown`のpreventDefaultを
            コンテナ1箇所に付けていたが、それだとファイル名テキストの
            ドラッグ選択も巻き込んで無効化してしまっていた。各`<button>`
            要素にのみ`guardButtonMouseDown`（`createButtonFocusGuard`）を
            個別に付ける方式に変更し、ファイル名は通常通り選択できるように
            した。Tabキーによるフォーカス移動は`mousedown`を経由しないため
            影響を受けず、キーボード操作は従来通り機能する。 */}
        <div
          ref={barContainerRef}
          data-overlay="bar"
          className="fixed bottom-[5.5rem] [@media(max-height:360px)]:bottom-6 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-[max(36rem,40vw)]"
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onFocus={() => setFocusTick((n) => n + 1)}
          onBlur={() => setFocusTick((n) => n + 1)}
        >
          <div className="flex items-center gap-1 bg-black/75 backdrop-blur-md rounded-2xl border border-white/10 pl-2 pr-1.5 py-1.5 shadow-2xl">
            {/* 左: 情報クラスタ（GPSサムネ[任意] + ファイル名 · 撮影日 · 位置n/N） */}
            <div className="flex items-center gap-2 min-w-0 flex-1">
              {hasGps && (
                <button
                  onClick={async () => {
                    const url = `https://www.google.com/maps?q=${image.exif!.gpsLatitude},${image.exif!.gpsLongitude}`;
                    await openUrl(url);
                  }}
                  onMouseDown={guardButtonMouseDown}
                  className="relative shrink-0 w-8 h-8 rounded-lg overflow-hidden border border-white/10 hover:border-white/20 transition-colors group"
                  title={
                    tileUrl ? `${t('locationMapAlt')} ${OSM_ATTRIBUTION}` : t('locationMapAlt')
                  }
                  aria-label={t('locationMapAlt')}
                >
                  {/* OpenStreetMap Tile Usage Policy: img タグではカスタム User-Agent を送れないため、
                    高速に写真をスキップするとレート制限を受ける可能性がある */}
                  {tileUrl && (
                    <>
                      <img
                        src={tileUrl}
                        alt={t('locationMapAlt')}
                        className="w-full h-full object-cover grayscale opacity-70 group-hover:opacity-100 group-hover:grayscale-0 transition-all"
                      />
                      {/* OSM のタイル利用条件: 帰属表示。32px のサムネに全文は入らないので、見える
                          「©」と全文のスクリーンリーダー用テキスト（ツールチップにも全文）で示す。 */}
                      <span
                        data-overlay="map-attribution"
                        className="absolute bottom-0 right-0 px-0.5 text-[7px] leading-[9px] text-white/80 bg-black/50 pointer-events-none"
                      >
                        <span aria-hidden="true">© OSM</span>
                        <span className="sr-only">{OSM_ATTRIBUTION}</span>
                      </span>
                    </>
                  )}
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none bg-black/10">
                    <MapPin size={12} className="text-white drop-shadow" fill="currentColor" />
                  </div>
                </button>
              )}

              {/* #114: 2行構成。1行目=ファイル名（情報クラスタの全幅を使い、縮む時は前半が
                  先に `…` で省略され、拡張子と末尾数文字は残る）、2行目=撮影日 · 位置 n/N。
                  以前は1行に並べ、日付と位置が `shrink-0` でファイル名だけが縮んだため、
                  日付+地図があるとファイル名の表示幅が 0 になった。2行目のうち縮むのは
                  撮影日だけ（位置は `shrink-0`）。2行の高さ(32px)は操作ボタンの高さ(36px)
                  以下なのでバーは高くならない。 */}
              <div
                className="select-text min-w-0 flex-1 flex flex-col text-xs leading-4"
                title={infoTooltip}
              >
                {/* 1行目: ファイル名。flex を使わずインラインで組む（flex の子はブロック化されて
                    選択・コピーに改行が入る）。前半=inline-block で縮み `…` で省略、後半=インライン
                    （拡張子+末尾数文字）。見た目用の2要素は aria-hidden で、全文は aria-label が担う。 */}
                <span
                  ref={nameRowRef}
                  data-overlay="filename"
                  role="group"
                  aria-label={fileName}
                  className="block min-w-0 overflow-hidden whitespace-nowrap text-white/75"
                >
                  <span
                    aria-hidden="true"
                    dir={fileNameRtl ? 'auto' : undefined}
                    className="inline-block align-bottom overflow-hidden text-ellipsis whitespace-pre"
                    style={{ maxWidth: 'calc(100% - var(--fw, 0px))' }}
                  >
                    {fileNameParts.head}
                  </span>
                  {fileNameParts.tail && (
                    <span data-fixed aria-hidden="true" className="whitespace-pre">
                      {fileNameParts.tail}
                    </span>
                  )}
                </span>
                {/* 2行目: 撮影日 · 位置。同じくインライン。縮むのは撮影日だけで、区切りと位置は
                    後半（data-fixed）として縮まない。 */}
                <span
                  ref={metaRowRef}
                  className="block min-w-0 overflow-hidden whitespace-nowrap text-white/60"
                >
                  {capturedDate && (
                    <span
                      data-overlay="date"
                      className="inline-block align-bottom overflow-hidden text-ellipsis tabular-nums text-white/60"
                      style={{ maxWidth: 'calc(100% - var(--fw, 0px))' }}
                    >
                      {capturedDate}
                    </span>
                  )}
                  <span data-fixed className="whitespace-pre">
                    {capturedDate && <span className="text-white/20">{' · '}</span>}
                    <span data-overlay="position" className="text-white/60 tabular-nums">
                      {positionText}
                    </span>
                  </span>
                </span>
              </div>
            </div>

            {/* 中央: 主要操作（前へ・一時停止・次へ） */}
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                onClick={onPrevious}
                onMouseDown={guardButtonMouseDown}
                disabled={!canGoBack}
                className={`p-2 ${canGoBack ? ICON_BTN : ICON_BTN_DISABLED}`}
                title={t('previousTooltip')}
                aria-label={t('previousTooltip')}
              >
                <ChevronLeft size={18} />
              </button>
              <button
                onClick={onTogglePause}
                onMouseDown={guardButtonMouseDown}
                className={`p-2 ${ICON_BTN}`}
                title={isPausedByUser ? t('playTooltip') : t('pauseTooltip')}
                aria-label={isPausedByUser ? t('playTooltip') : t('pauseTooltip')}
              >
                {isPausedByUser ? <Play size={20} /> : <Pause size={20} />}
              </button>
              <button
                onClick={onNext}
                onMouseDown={guardButtonMouseDown}
                className={`p-2 ${ICON_BTN}`}
                title={t('nextTooltip')}
                aria-label={t('nextTooltip')}
              >
                <ChevronRight size={18} />
              </button>
            </div>

            {/* 右: 副次操作（ピック・…メニュー） */}
            <div className="flex items-center gap-0.5 shrink-0 relative">
              <button
                onClick={handlePick}
                onMouseDown={guardButtonMouseDown}
                className={`p-2 ${ICON_BTN}`}
                title={t('pickTooltip')}
                aria-label={t('pickTooltip')}
              >
                <HandGrab size={16} />
              </button>

              <button
                onClick={() => {
                  setShowMoreMenu(!showMoreMenu);
                  setShowExcludeSubmenu(false);
                }}
                onMouseDown={guardButtonMouseDown}
                className={`p-2 ${ICON_BTN}`}
                title={t('menuTooltip')}
                aria-label={t('menuTooltip')}
                aria-haspopup="menu"
                aria-expanded={showMoreMenu}
              >
                <Ellipsis size={16} />
              </button>

              {/* サブメニュー。バーが画面右寄りに広がっても収まるよう左側へ展開する */}
              {showMoreMenu && (
                <>
                  {/* #66レビュー3巡目must: この背景幕はクリックでメニューを閉じる
                      ためのもの（写真をクリックしても閉じるべき）。祖先の操作
                      バー（`fixed bottom-6 ... -translate-x-1/2`）が
                      transform（＋その中のガラス調バー本体が持つ
                      backdrop-blur-md）を持つため、CSSの仕様上
                      `position:fixed`な子要素の含有ブロックがそのバー自身の
                      矩形に限定されてしまい、`inset-0`が画面全体ではなく
                      バーの小さな矩形にしかならず、バーの外（写真等）を
                      クリックしても背景幕に当たらずメニューが閉じなかった
                      （1巡目の視覚刷新でバーにtransformを持たせて以来の回帰）。
                      `createPortal`で`document.body`直下に出し、transform/
                      backdrop-filterを持つ祖先の影響を受けないようにする。 */}
                  {createPortal(
                    <div className="fixed inset-0 z-40" onClick={handleMoreMenuBackdropClick} />,
                    document.body,
                  )}
                  <div className="absolute bottom-full right-0 mb-2 bg-black/90 rounded-xl shadow-2xl border border-white/10 p-1.5 space-y-0.5 w-52 z-50 backdrop-blur-md">
                    <button
                      onClick={handleOpenDirectory}
                      onMouseDown={guardButtonMouseDown}
                      disabled={isOpeningDirectory}
                      className="w-full p-2 rounded-lg hover:bg-white/10 text-left text-sm text-white/60 hover:text-white/90 transition-colors flex items-center gap-2"
                    >
                      <FolderOpen size={14} />
                      {t('openInFileManager')}
                    </button>

                    <button
                      onClick={(e) => {
                        // #66レビュー3巡目should: マウスクリック(detail>0)か
                        // キーボードのEnter/Space起動(detail===0)かを
                        // App.tsx側のuseFocusTrap呼び出しへ伝える。
                        onOpenPickTab(e.detail > 0);
                        setShowMoreMenu(false);
                      }}
                      onMouseDown={guardButtonMouseDown}
                      className="w-full p-2 rounded-lg hover:bg-white/10 text-left text-sm text-white/60 hover:text-white/90 transition-colors flex items-center gap-2"
                    >
                      <HandGrab size={14} />
                      {t('viewPicks')}
                    </button>

                    {/* 除外サブメニュー (#110)。親メニューは操作バーの上に出るので、
                        `top-0`（項目の上端基準で下へ伸ばす）だと最後の項目が画面外・
                        操作バーへはみ出す。広い画面では項目の下端基準（`bottom-0`）で
                        親メニューの左へ、幅430px以下では親メニューの左に置く余白が
                        無い（親メニュー右端の位置 約231px ＋ 余白4px ＋ サブ192px ＋ 余白4px = 431px 未満では収まらない）ので、項目の真上（右端揃え）へ重ねて展開する。
                        側方展開の `mr-[11px]` は、この relative 箱が親メニューの内側（border 1px
                        ＋ padding 6px）にあるぶんを足して、サブメニュー右端が親メニュー枠の
                        4px 左に来るようにするため。積み重ね時の `max-h` は極端に低い画面
                        （高さ300px級）で上端が右上のボタン群に重ならないようにする。
                        高さ360px以下は項目の縦余白も詰めて収め、それでも足りないときだけ
                        縦スクロールする。 */}
                    <div className="relative">
                      <button
                        onClick={() => setShowExcludeSubmenu(!showExcludeSubmenu)}
                        onMouseDown={guardButtonMouseDown}
                        className="w-full p-2 rounded-lg hover:bg-white/10 text-left text-sm text-white/60 hover:text-white/90 transition-colors flex items-center gap-2"
                        aria-haspopup="menu"
                        aria-expanded={showExcludeSubmenu}
                      >
                        <Ban size={14} />
                        {t('excludeMenuLabel')}
                        <ChevronLeft size={12} className="ml-auto" />
                      </button>
                      {showExcludeSubmenu && (
                        <div className="absolute right-full bottom-0 mr-[11px] max-[430px]:right-0 max-[430px]:bottom-full max-[430px]:mr-0 max-[430px]:mb-1 max-[430px]:max-h-[calc(100vh-262px)] max-[430px]:[@media(max-height:360px)]:max-h-[calc(100vh-198px)] max-[430px]:overflow-y-auto max-[430px]:[@media(max-height:360px)]:[&>button]:py-1 bg-black/90 rounded-xl shadow-2xl border border-white/10 p-1.5 space-y-0.5 w-48 z-50 backdrop-blur-md">
                          <button
                            onClick={() => handleExclude('date')}
                            onMouseDown={guardButtonMouseDown}
                            className="w-full p-2 rounded-lg hover:bg-white/10 text-left text-sm text-white/60 hover:text-white/90 transition-colors"
                          >
                            {t('excludeByDate')}
                          </button>
                          <button
                            onClick={() => handleExclude('directory')}
                            onMouseDown={guardButtonMouseDown}
                            className="w-full p-2 rounded-lg hover:bg-white/10 text-left text-sm text-white/60 hover:text-white/90 transition-colors"
                          >
                            {t('excludeByDirectory')}
                          </button>
                          <button
                            onClick={() => handleExclude('file')}
                            onMouseDown={guardButtonMouseDown}
                            className="w-full p-2 rounded-lg hover:bg-white/10 text-left text-sm text-white/60 hover:text-white/90 transition-colors"
                          >
                            {t('excludeByFile')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* #183: 再生順のサムネイル列（画面下端）。操作バーと同じくホバー中は再生を止める。
            Tab 順のため DOM では操作バーの後ろに置く。 */}
        {onJump && (
          <Filmstrip
            active={!isIdle || overlayKeyboardFocused}
            refreshKey={`${displayToken}:${totalImages}`}
            onJump={onJump}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            onFocusChange={(focused) => {
              setFocusTick((n) => n + 1);
              onStripFocusChange?.(focused);
            }}
          />
        )}
      </div>
    </>
  );
});
