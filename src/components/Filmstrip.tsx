import { useCallback, useEffect, useRef, useState } from 'react';
import { getTimeline } from '../lib/tauri';
import { useT } from '../lib/i18n';
import type { TimelineWindow } from '../types';
import { Thumbnail } from './Settings/Thumbnail';

/** 1枠の一辺（px）と、隣の枠までの送り幅。 */
import { isFocusVisible } from '../lib/keyboardShortcuts';
export const FILMSTRIP_ITEM = 64;
export const FILMSTRIP_STEP = 68;
/** 見えている範囲の前後に余分に取る件数。 */
const OVERSCAN = 6;
/** これ以上動かしたらドラッグとみなしてクリックを無効にする（px）。 */
const DRAG_THRESHOLD = 4;
const THUMB_DELAY_MS = 120;

interface FilmstripProps {
  /** 表示中（idleでない）。隠れている間は取り直さない。 */
  active: boolean;
  /** 変わるたびに一覧を取り直して「今」を中央に戻す。 */
  refreshKey: string;
  onJump: (index: number, path: string) => Promise<void> | void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  /** 列にキーボードのフォーカスがあるか（表示の維持と自動送りの停止に使う）。 */
  onFocusChange?: (keyboardFocused: boolean) => void;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * 画面下端の、再生順（左=履歴・中央=今・右=これから）のサムネイル列（#183）。
 * 10万件でも重くならないよう、見えている範囲だけを取得して描画する。
 */
export function Filmstrip({
  active,
  refreshKey,
  onJump,
  onMouseEnter,
  onMouseLeave,
  onFocusChange,
}: FilmstripProps) {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<TimelineWindow | null>(null);
  const [width, setWidth] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  // ジャンプが何も変えなかった（一覧が古かった）時も取り直すための番号。
  const [reload, setReload] = useState(0);
  const requestRef = useRef(0);
  const needsCenterRef = useRef(true);
  const draggedRef = useRef(false);
  // Tab で止まるのは列全体で1か所。矢印キーで移した位置（null は「今」）。
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  // 描画後にフォーカスを移す先。
  const pendingFocusRef = useRef<number | 'current' | null>(null);
  const onFocusChangeRef = useRef(onFocusChange);
  useEffect(() => {
    onFocusChangeRef.current = onFocusChange;
  });
  useEffect(() => () => onFocusChangeRef.current?.(false), []);

  const visibleCount = Math.ceil((width || window.innerWidth) / FILMSTRIP_STEP) + 1;

  const fetchWindow = useCallback(async (start: number | null, count: number) => {
    const id = ++requestRef.current;
    try {
      const result = await getTimeline(start, count);
      if (id !== requestRef.current) return;
      // 中央へ寄せ直す時に列を操作中なら、フォーカスは新しい「今」へ。
      if (needsCenterRef.current && scrollRef.current?.contains(document.activeElement)) {
        pendingFocusRef.current = 'current';
      }
      setData(result ?? null);
    } catch (err) {
      console.error('Failed to get timeline:', err);
    }
  }, []);

  // 中身が変わった: 「今」を中心に取り直す。
  useEffect(() => {
    if (!active) return;
    needsCenterRef.current = true;
    setFocusIndex(null);
    void fetchWindow(null, visibleCount + OVERSCAN * 2);
    // 幅の変化は下のスクロール追従が拾う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, refreshKey, reload, fetchWindow]);

  const total = data?.total ?? 0;
  const hasItems = total > 0;
  // 左右の余白: scrollLeft = index * STEP で index 番目が中央に来る。
  const padding = Math.max(0, (width - FILMSTRIP_ITEM) / 2);

  // 中身が無くなって列が消える時は blur が来ないことがある。
  useEffect(() => {
    if (!hasItems) onFocusChangeRef.current?.(false);
  }, [hasItems]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [hasItems]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !data || !needsCenterRef.current || width === 0) return;
    needsCenterRef.current = false;
    el.scrollLeft = (data.current ?? 0) * FILMSTRIP_STEP;
    setScrollLeft(el.scrollLeft);
  }, [data, width]);

  // スクロールで取得済みの範囲を外れたら取り直す。
  useEffect(() => {
    if (!active || !data || needsCenterRef.current || data.items.length === 0) return;
    const first = Math.max(0, Math.floor((scrollLeft - padding) / FILMSTRIP_STEP));
    const last = Math.min(data.total - 1, first + visibleCount);
    const loadedFirst = data.items[0].index;
    const loadedLast = data.items[data.items.length - 1].index;
    if (first >= loadedFirst && last <= loadedLast) return;
    void fetchWindow(Math.max(0, first - OVERSCAN), visibleCount + OVERSCAN * 2);
  }, [active, data, scrollLeft, padding, visibleCount, fetchWindow]);

  // 縦ホイールも横スクロールにする（トラックパッドの横は標準のまま）。
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.currentTarget.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 40 : 1);
  };

  // マウスのドラッグでスクロールする（タッチは標準のスクロール）。
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    draggedRef.current = false;
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const startLeft = el.scrollLeft;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (Math.abs(dx) > DRAG_THRESHOLD) draggedRef.current = true;
      if (draggedRef.current) el.scrollLeft = startLeft - dx;
    };
    const up = () => {
      // 直後の click だけを無効にする（残すと次の Enter/Space が無視される）。
      window.setTimeout(() => {
        draggedRef.current = false;
      }, 0);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const handleClick = async (index: number, path: string) => {
    if (draggedRef.current || index === data?.current) return;
    if (scrollRef.current?.contains(document.activeElement)) pendingFocusRef.current = 'current';
    await onJump(index, path);
    setReload((n) => n + 1);
  };

  // 左右の矢印で列の中を移動する（空き枠は飛ばす）。
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    const el = scrollRef.current;
    const from = Number((e.target as HTMLElement).dataset.index ?? NaN);
    if (!step || !el || !data || Number.isNaN(from)) return;
    e.preventDefault();
    let next = from + step;
    while (data.items.some((item) => item.index === next && item.excluded)) next += step;
    if (next < 0 || next >= data.total) return;
    pendingFocusRef.current = next;
    setFocusIndex(next);
    el.scrollLeft = next * FILMSTRIP_STEP;
    setScrollLeft(el.scrollLeft);
  };

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null || !data) return;
    // ジャンプ後は、取り直しで「今」が中央に来てから移す。
    const index = pending === 'current' ? data.current : pending;
    const button = scrollRef.current?.querySelector<HTMLButtonElement>(`[data-index="${index}"]`);
    if (!button) return;
    if (pending !== 'current' || button.getAttribute('aria-current')) {
      pendingFocusRef.current = null;
      button.focus({ preventScroll: true });
    }
  }, [data, focusIndex]);

  // 取り直しでフォーカス中のボタンが消えても blur は来ないので、ここで解除を知らせる。
  useEffect(() => {
    if (!data || pendingFocusRef.current !== null) return;
    if (!scrollRef.current?.contains(document.activeElement)) onFocusChangeRef.current?.(false);
  }, [data]);

  if (!data || !hasItems) return null;

  const focusable = data.items.filter((item) => !item.excluded);
  const tabStop = (
    focusable.find((item) => item.index === focusIndex) ??
    focusable.find((item) => item.index === data.current) ??
    focusable[0]
  )?.index;

  return (
    <div
      className="fixed bottom-1 [@media(max-height:360px)]:hidden left-0 right-0 z-40 bg-black/75 backdrop-blur-md border-y border-white/10 py-1.5"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onFocus={(e) => {
        if (isFocusVisible(e.target)) onFocusChange?.(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) onFocusChange?.(false);
      }}
    >
      <div
        ref={scrollRef}
        data-overlay="filmstrip"
        role="group"
        aria-label={t('filmstripLabel')}
        // スクロール枠自体は Tab で止めない（Chrome はスクロール領域もフォーカス対象にする）。
        tabIndex={-1}
        className="overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onMouseDown={(e) => e.preventDefault()}
      >
        <div
          className="relative"
          style={{
            height: FILMSTRIP_ITEM,
            width: padding * 2 + (total - 1) * FILMSTRIP_STEP + FILMSTRIP_ITEM,
          }}
        >
          {data.items.map((item) => {
            const isCurrent = item.index === data.current;
            const style = {
              left: padding + item.index * FILMSTRIP_STEP,
              width: FILMSTRIP_ITEM,
              height: FILMSTRIP_ITEM,
            };
            if (item.excluded) {
              return (
                <div
                  key={item.index}
                  data-excluded="true"
                  className="absolute top-0 rounded-lg border border-white/5"
                  style={style}
                />
              );
            }
            const name = baseName(item.path);
            const isPast = data.current !== null && item.index < data.current;
            return (
              <button
                key={`${item.index}:${item.path}`}
                type="button"
                data-index={item.index}
                tabIndex={item.index === tabStop ? 0 : -1}
                aria-current={isCurrent ? 'true' : undefined}
                aria-label={name}
                title={name}
                onClick={() => void handleClick(item.index, item.path)}
                className={`absolute top-0 rounded-lg overflow-hidden border-2 transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-white focus-visible:opacity-100 ${
                  isCurrent
                    ? 'border-white/90'
                    : `border-transparent hover:border-white/50 hover:opacity-100 ${isPast ? 'opacity-50' : 'opacity-80'}`
                }`}
                style={style}
              >
                <Thumbnail path={item.path} compact delayMs={THUMB_DELAY_MS} />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
