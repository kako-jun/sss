import { useState, useEffect, useCallback, useRef } from 'react';
import { getNextImage, getPreviousImage, jumpToTimeline, undoDisplayCount } from '../lib/tauri';
import type { ImageInfo, ImageNavigationResult } from '../types';
import { clampDisplayInterval, mediaWatchdogMs } from '../constants';

/**
 * 読込失敗（`ImageNavigationResult.kind === 'loadFailed'`）を自動で読み飛ばす際の
 * 連続失敗上限（#65）。バックエンド側の `MAX_MISSING_FILE_SKIPS`（消失ファイルの
 * 読み飛ばし）とは別レイヤーの話で、こちらは「1回の `get_next_image` 呼び出し
 * それ自体」がキャッシュ変換失敗/タイムアウトを返し続けるケースに対する保険。
 * 際限なく自動再試行してAPIを叩き続けないよう、ここで打ち切って通知に切り替える。
 */
const MAX_CONSECUTIVE_LOAD_FAILURES = 5;

/**
 * 描画側（`<img>`/`<video>` の `onError`）の連続失敗の上限（#120）。バックエンドは
 * ファイルの存在しか確認できず、0バイト・破損ファイルはWebViewで初めて失敗が分かる。
 * 失敗したら即座に次へ進むが、フォルダ全件が壊れている場合に際限なく次を引き続けて
 * CPU・IPCを空転させないよう、連続でこの件数失敗したら停止して案内に切り替える。
 * 1枚でも表示に成功（`handleMediaReady`）すれば数え直す。
 */
const MAX_CONSECUTIVE_MEDIA_FAILURES = 10;

/** `undo_display_count` がこれより長くかかったら診断ログを出す（ミリ秒、#120）。 */
const UNDO_SLOW_WARN_MS = 1000;

/** 連続でこの件数失敗した時点から、控えめなトースト（スキップ中）を出す（#120）。 */
const MEDIA_FAILURE_TOAST_THRESHOLD = 3;
/** スキップ中トーストを出し続ける時間。失敗が続く限り延長される。 */
const MEDIA_FAILURE_TOAST_MS = 6000;

/**
 * フロントに露出する「今アプリが伝えるべき状態」（#65）。
 * `ImageNavigationResult` をそのまま返さないのは、`found` はそのまま
 * `currentImage` に格納してしまい、それ以外の「案内が要る状態」だけをここに
 * 残したいため。
 */
/**
 * メディアの失敗の原因（#120）。`error`=`onError`（ファイルが本当に読めない）、
 * `watchdog`=読込完了も失敗も来ないまま待ち時間を超えた（遅いだけの可能性がある）。
 */
type MediaFailureCause = 'error' | 'watchdog';

export type SlideshowNotice =
  | { kind: 'emptyPlaylist' }
  | { kind: 'rootUnavailable' }
  | { kind: 'loadFailedGaveUp' }
  // #120: 描画に失敗した画像が連続して上限に達した（全件壊れている可能性）。
  | { kind: 'noReadableImages' }
  // #120: 全件破損とは断定できないが、連続して読み込めなかったので止めた（「続ける」で再開）。
  | { kind: 'mediaFailureStreak' }
  | { kind: 'error'; message: string };

/**
 * スライドショー管理フック（#65で全面改修）。
 *
 * 旧実装との主な違い:
 * - `isPlaying` はこのフックの内部状態ではなく、呼び出し側（`App.tsx`）が
 *   「ホバー中でも設定画面でもユーザー一時停止でもない」から導出した値を
 *   毎レンダー渡す（問題4: 再スキャン後に勝手に再生開始する不具合の根絶。
 *   `initialize` が何を呼ぼうと、導出元のフラグが変わらない限り再生は始まらない）。
 * - `get_next_image`/`get_previous_image` の結果はタグ付き `ImageNavigationResult`
 *   で区別し、`'No more images'` 等の文字列比較をしない（問題1・9）。
 * - 同時実行ガード（`inFlightRef`）とリクエストID（`requestIdRef`）で、
 *   キーリピートやタイマーと手動操作の重なりによる二重カウント・古い応答の
 *   後着を防ぐ（問題3）。
 * - タイマーは画像の実表示開始（`<img onLoad>`、`handleMediaReady`）を起点にし、
 *   `setTimeout` + 残り時間の保持で一時停止/再開をまたぐ（問題6）。プログレスは
 *   60fpsのポーリングではなくCSS transitionで表現するため、ここでは
 *   「アンカー%」と「アンカーからのtransition時間(ms)」の2値だけを返す。
 *
 * @param interval 表示間隔（ミリ秒）。不正値は `clampDisplayInterval` で丸める。
 * @param isPlaying 再生中かどうか（呼び出し側で導出した派生値）。
 */
export function useSlideshow(
  interval: number = 10000,
  isPlaying: boolean = false,
  playlistTotal: number = 0,
) {
  const safeInterval = clampDisplayInterval(interval);

  const [currentImage, setCurrentImage] = useState<ImageInfo | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [notice, setNotice] = useState<SlideshowNotice | null>(null);
  // #65レビューM2: `found`を受け取るたびに1増える世代番号。1件だけのプレイリスト
  // 等で同じpathが連続で返ると、Slideshow側のkey/srcが変わらず<img onLoad>/
  // <video onEnded>が再発火しない（タイマーが張られない・動画が永久に止まる）
  // 不具合の修正に使う（`Slideshow`が`key={path + displayToken}`にする）。
  const [displayToken, setDisplayToken] = useState(0);
  // #120: 壊れた画像を連続でスキップしている間だけ出す控えめなトースト用の件数。
  const [mediaSkipToast, setMediaSkipToast] = useState<{ count: number } | null>(null);

  // プログレスバー用の2値。バーの見た目は呼び出し側がCSS transitionで表現する:
  //   transition: progressDurationMs > 0 ? `transform ${progressDurationMs}ms linear` : 'none'
  //   transform: `scaleX(${progressPercent / 100})`
  // 新しいメディアの読み込み/一時停止時は duration=0 でその場に固定（0%または
  // 一時停止時点の%にジャンプ）、再生開始/再開時は duration=残り時間、percent=100
  // にして「今の位置→100%」をブラウザに補間させる（60fpsのsetStateを行わない）。
  const [progressPercent, setProgressPercent] = useState(0);
  const [progressDurationMs, setProgressDurationMs] = useState(0);

  const inFlightRef = useRef(false);
  // #120: このセッション中に描画に失敗したパス。同じ壊れた画像が再び返ってきても
  // 描画せず（黒いちらつきを出さず）その場で読み飛ばす。再スキャン（`initialize`）で
  // 破棄する（ファイルが直された可能性があるため）。
  const failedPathsRef = useRef<Set<string>>(new Set());
  // #120: 描画に成功するまでの連続失敗数。
  const mediaFailureStreakRef = useRef(0);
  const mediaToastTimerRef = useRef<number | undefined>(undefined);
  // 同時実行ガード（inFlightRef）が既に「1度に1回しか呼ばせない」を保証しているため、
  // 通常運用ではrequestIdによる「古い応答の破棄」が実際に発火することはほぼ無い
  // （#65レビューnit: 二重の仕組みであることを明記）。それでも残しているのは、
  // 万一inFlightRefのガードをすり抜けるコード変更が将来入っても後着の古い応答を
  // 確実に無視できるようにするための保険。
  const requestIdRef = useRef(0);
  // 直近に呼んだ方向（#65レビュー質問決定: 「前へ」の途中でonErrorになった場合は
  // loadPreviousImageでさらに戻る、前進中は次へ進む）。`continueInLastDirection`が
  // 自動再試行(error/rootUnavailable)とonError時の続行の両方から使う。
  const lastDirectionRef = useRef<'next' | 'previous'>('next');

  // #120: 失敗の「鮮度」判定（await中に手動で別の画像へ移っていないか）と、全件破損の判定
  // （失敗セット件数 >= 再生リスト総数。0=総数不明）に使う最新値。
  const currentPathRef = useRef<string | null>(null);
  currentPathRef.current = currentImage?.path ?? null;
  const playlistTotalRef = useRef(playlistTotal);
  playlistTotalRef.current = playlistTotal;
  // #120: 画像/動画の読込完了(onLoad/loadeddata)も失敗(onError)も来ない場合の見張り。
  const watchdogTimerRef = useRef<number | undefined>(undefined);
  const handleMediaFailureRef = useRef<(path: string, cause?: MediaFailureCause) => Promise<void>>(
    async () => {},
  );

  const isCurrentVideo = currentImage?.isVideo ?? false;
  const isCurrentVideoRef = useRef(isCurrentVideo);
  isCurrentVideoRef.current = isCurrentVideo;

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const intervalRef = useRef(safeInterval);
  intervalRef.current = safeInterval;

  const remainingMsRef = useRef(safeInterval);
  // 「今表示中のメディアのタイマーが実際に基準にしている間隔」のスナップショット
  // （#65レビューnit）。`intervalRef`は設定変更で即座に書き換わるが、表示間隔の
  // 変更は次のメディアから反映する方針（このファイル末尾のコメント参照）のため、
  // 一時停止%の計算はこのスナップショット基準で行う必要がある。`intervalRef`を
  // そのまま使うと、再生中に間隔を変えてから一時停止した時、
  // `remainingMsRef`（旧intervalで計算済み）と`intervalRef.current`（新interval）が
  // 食い違い、100%を超えたり負になったりするおかしな%になっていた。
  const activeIntervalRef = useRef(safeInterval);
  const timerStartRef = useRef(0);
  const timeoutRef = useRef<number | undefined>(undefined);

  const clearAdvanceTimer = useCallback(() => {
    if (timeoutRef.current !== undefined) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = undefined;
    }
  }, []);

  // 進行中のタイマーを止め、経過分を差し引いた残り時間を保持する
  // （一時停止。問題6: 「再開時に残り時間を捨てて0から」を修正）。
  const pauseAdvanceTimer = useCallback(() => {
    if (timeoutRef.current === undefined) return;
    const elapsed = Date.now() - timerStartRef.current;
    clearAdvanceTimer();
    remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed);
    // #65レビューnit: intervalRef.current（再生中に変更されうる「次に使う値」）
    // ではなく、今のタイマーが実際に基準にしていたactiveIntervalRefを使う。
    const total = activeIntervalRef.current;
    const frozenPercent =
      total > 0 ? Math.min(100, ((total - remainingMsRef.current) / total) * 100) : 100;
    setProgressDurationMs(0);
    setProgressPercent(frozenPercent);
  }, [clearAdvanceTimer]);

  // 残り時間ぶんの setTimeout を張り、プログレスは「今の%→100%」への
  // transitionをブラウザに任せる。
  const startAdvanceTimer = useCallback(
    (onFire: () => void) => {
      clearAdvanceTimer();
      const duration = remainingMsRef.current;
      timerStartRef.current = Date.now();
      timeoutRef.current = window.setTimeout(() => {
        timeoutRef.current = undefined;
        onFire();
      }, duration);
      setProgressDurationMs(duration);
      setProgressPercent(100);
    },
    [clearAdvanceTimer],
  );

  // 新しいメディアの表示が確定した瞬間に呼ぶ: タイマー/プログレスを初期化する。
  const resetTimerForNewMedia = useCallback(() => {
    clearAdvanceTimer();
    remainingMsRef.current = intervalRef.current;
    activeIntervalRef.current = intervalRef.current;
    setProgressDurationMs(0);
    setProgressPercent(0);
  }, [clearAdvanceTimer]);

  const clearWatchdog = useCallback(() => {
    window.clearTimeout(watchdogTimerRef.current);
    watchdogTimerRef.current = undefined;
  }, []);

  const clearMediaSkipToast = useCallback(() => {
    window.clearTimeout(mediaToastTimerRef.current);
    mediaToastTimerRef.current = undefined;
    setMediaSkipToast(null);
  }, []);

  /**
   * 描画失敗を1件数える（#120）。連続失敗が閾値を超えたら控えめなトーストを出し、
   * 失敗セットが再生リスト総数に達した（=全件破損）か、連続失敗が上限に達したら再生を止めて
   * 案内へ切り替える（前者は「読み込める画像がありません」、後者は断定せず「連続して
   * 読み込めませんでした」＋「続ける」）。総数が不明(0)の時は後者。
   * @returns まだ次へ進んでよいなら true、打ち切ったなら false。
   */
  const registerMediaFailure = useCallback((): boolean => {
    mediaFailureStreakRef.current += 1;
    const streak = mediaFailureStreakRef.current;
    const total = playlistTotalRef.current;
    const allBroken = total > 0 && failedPathsRef.current.size >= total;
    if (allBroken || streak >= MAX_CONSECUTIVE_MEDIA_FAILURES) {
      mediaFailureStreakRef.current = 0;
      clearAdvanceTimer();
      clearWatchdog();
      clearMediaSkipToast();
      setCurrentImage(null);
      setNotice({ kind: allBroken ? 'noReadableImages' : 'mediaFailureStreak' });
      return false;
    }
    if (streak >= MEDIA_FAILURE_TOAST_THRESHOLD) {
      setMediaSkipToast({ count: streak });
      window.clearTimeout(mediaToastTimerRef.current);
      mediaToastTimerRef.current = window.setTimeout(
        () => setMediaSkipToast(null),
        MEDIA_FAILURE_TOAST_MS,
      );
    }
    return true;
  }, [clearAdvanceTimer, clearWatchdog, clearMediaSkipToast]);

  /**
   * 表示を始めた画像/動画の見張りを張る（#120）。`max(表示間隔, 10秒)` のあいだ読込完了も
   * 失敗も来なければ、失敗として扱い強制的に次へ進む（実アプリで報告された「黒画面が
   * 間隔の間ずっと続く」への保険。原因診断を隠さないよう発動時は console.warn に残す）。
   * 一時停止中は進めず、同じ時間だけ張り直す。
   */
  const armWatchdog = useCallback(
    (path: string) => {
      clearWatchdog();
      const startedAt = Date.now();
      const ms = mediaWatchdogMs(intervalRef.current);
      const fire = () => {
        watchdogTimerRef.current = undefined;
        if (!isPlayingRef.current) {
          watchdogTimerRef.current = window.setTimeout(fire, ms);
          return;
        }
        console.warn(
          `[sss] media watchdog: no load/error for ${((Date.now() - startedAt) / 1000).toFixed(1)}s, skipping`,
          { path, navigationInFlight: inFlightRef.current },
        );
        void handleMediaFailureRef.current(path, 'watchdog');
      };
      watchdogTimerRef.current = window.setTimeout(fire, ms);
    },
    [clearWatchdog],
  );

  /**
   * バックエンドが返した `found` が、このセッションで既に描画に失敗したパスなら
   * 描画せず読み飛ばす（#120）。前進時はバックエンドが加算済みの表示回数を取り消す。
   * @returns 'ok'=通常どおり表示 / 'skip'=読み飛ばして再取得 / 'giveUp'=上限到達で打ち切り
   */
  const screenKnownBroken = useCallback(
    async (
      result: ImageNavigationResult,
      undoCount: boolean,
    ): Promise<'ok' | 'skip' | 'giveUp'> => {
      if (result.kind !== 'found' || !failedPathsRef.current.has(result.data.path)) return 'ok';
      if (undoCount) {
        try {
          await undoDisplayCount(result.data.path);
        } catch (err) {
          console.error('Failed to undo display count:', err);
        }
      }
      return registerMediaFailure() ? 'skip' : 'giveUp';
    },
    [registerMediaFailure],
  );

  /**
   * `<img onLoad>` から呼ぶ（問題6: タイマー起点をIPC応答時点でなく実表示開始に）。
   * 動画は `onEnded` で自走するため、ここでは何もしない。
   */
  const handleMediaReady = useCallback(() => {
    // #120: 描画に成功したので連続失敗の数え直し（動画は loadeddata で呼ばれる）。
    // 見張りを解除し、スキップ中トーストも消す（成功で連続が途切れた）。
    // 既知の限界（out of scope）: 見張りは「最初の読込完了」までしか見ない。動画が最初の
    // フレームだけ読めて再生が始まらない場合（loadeddata 後に止まる）は見張りが解除済みで、
    // 自力では進まない（従来どおり onEnded/onError/手動操作に委ねる）。
    mediaFailureStreakRef.current = 0;
    clearWatchdog();
    clearMediaSkipToast();
    if (isCurrentVideoRef.current) return;
    remainingMsRef.current = intervalRef.current;
    activeIntervalRef.current = intervalRef.current;
    setProgressDurationMs(0);
    setProgressPercent(0);
    if (isPlayingRef.current) {
      startAdvanceTimer(() => {
        void loadNextImageRef.current();
      });
    }
  }, [startAdvanceTimer, clearWatchdog, clearMediaSkipToast]);

  // loadNextImage/loadPreviousImage は下で定義するが、handleMediaReady/effect
  // からも参照したいため ref経由で先に穴を用意しておく（TDZを避ける）。
  const loadNextImageRef = useRef<() => Promise<void>>(async () => {});
  const loadPreviousImageRef = useRef<() => Promise<void>>(async () => {});

  const applyNextResult = useCallback(
    (result: ImageNavigationResult): 'stop' | 'retry' => {
      switch (result.kind) {
        case 'found':
          setCurrentImage(result.data);
          setDisplayToken((t) => t + 1);
          setNotice(null);
          resetTimerForNewMedia();
          armWatchdog(result.data.path);
          return 'stop';
        case 'emptyPlaylist':
          clearWatchdog();
          setCurrentImage(null);
          setNotice({ kind: 'emptyPlaylist' });
          return 'stop';
        case 'rootUnavailable':
          // 前の画像を維持する（問題: フォルダ接続不可時に鑑賞中の画像を消さない）。
          setNotice({ kind: 'rootUnavailable' });
          return 'stop';
        case 'loadFailed':
          return 'retry';
        case 'noHistory':
          // get_next_image では通常発生しない防御的分岐。
          return 'stop';
      }
    },
    [resetTimerForNewMedia, armWatchdog, clearWatchdog],
  );

  const loadNextImage = useCallback(async () => {
    if (inFlightRef.current) return; // 同時実行ガード（問題3）
    lastDirectionRef.current = 'next';
    inFlightRef.current = true;
    const myId = ++requestIdRef.current; // 古い応答破棄用
    setIsLoading(true);
    try {
      let failures = 0;
      for (;;) {
        let result: ImageNavigationResult;
        try {
          result = await getNextImage();
        } catch (err) {
          if (myId !== requestIdRef.current) return; // 破棄された呼び出し
          setNotice({ kind: 'error', message: String(err) });
          return;
        }
        if (myId !== requestIdRef.current) return; // 破棄された呼び出し

        const screened = await screenKnownBroken(result, true);
        if (myId !== requestIdRef.current) return;
        if (screened === 'giveUp') return;
        if (screened === 'skip') continue;

        const outcome = applyNextResult(result);
        if (outcome === 'stop') return;

        // 'retry': 読込失敗は自動で次へ（連続失敗上限つき、問題1・#62/#63コメント由来）
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_LOAD_FAILURES) {
          setNotice({ kind: 'loadFailedGaveUp' });
          return;
        }
      }
    } finally {
      inFlightRef.current = false;
      if (myId === requestIdRef.current) setIsLoading(false);
    }
  }, [applyNextResult, screenKnownBroken]);

  loadNextImageRef.current = loadNextImage;

  const loadPreviousImage = useCallback(async () => {
    if (inFlightRef.current) return;
    lastDirectionRef.current = 'previous';
    inFlightRef.current = true;
    const myId = ++requestIdRef.current;
    setIsLoading(true);
    try {
      let failures = 0;
      for (;;) {
        let result: ImageNavigationResult;
        try {
          result = await getPreviousImage();
        } catch (err) {
          if (myId !== requestIdRef.current) return;
          setNotice({ kind: 'error', message: String(err) });
          return;
        }
        if (myId !== requestIdRef.current) return;

        // 戻る方向は表示回数を加算しないので取り消さない。
        const screened = await screenKnownBroken(result, false);
        if (myId !== requestIdRef.current) return;
        if (screened === 'giveUp') return;
        if (screened === 'skip') continue;

        switch (result.kind) {
          case 'found':
            setCurrentImage(result.data);
            setDisplayToken((t) => t + 1);
            setNotice(null);
            resetTimerForNewMedia();
            armWatchdog(result.data.path);
            return;
          case 'noHistory':
            // 履歴の先頭（境界）。エラーではないので何もしない。
            return;
          case 'rootUnavailable':
            setNotice({ kind: 'rootUnavailable' });
            return;
          case 'emptyPlaylist':
            setCurrentImage(null);
            setNotice({ kind: 'emptyPlaylist' });
            return;
          case 'loadFailed':
            failures += 1;
            if (failures >= MAX_CONSECUTIVE_LOAD_FAILURES) {
              setNotice({ kind: 'loadFailedGaveUp' });
              return;
            }
            continue;
        }
      }
    } finally {
      inFlightRef.current = false;
      if (myId === requestIdRef.current) setIsLoading(false);
    }
  }, [resetTimerForNewMedia, screenKnownBroken, armWatchdog]);

  loadPreviousImageRef.current = loadPreviousImage;

  /**
   * サムネイル列で選んだ画像へ飛ぶ（#183）。`index`/`path` が古ければ何も起きない。
   * 読み込めなかった場合は次の画像へ進む。
   */
  const jumpTo = useCallback(
    async (index: number, path: string) => {
      if (inFlightRef.current) return;
      lastDirectionRef.current = 'next';
      inFlightRef.current = true;
      const myId = ++requestIdRef.current;
      setIsLoading(true);
      let outcome: 'stop' | 'retry' = 'stop';
      try {
        const result = await jumpToTimeline(index, path);
        if (myId !== requestIdRef.current) return;
        outcome = applyNextResult(result);
      } catch (err) {
        if (myId === requestIdRef.current) setNotice({ kind: 'error', message: String(err) });
      } finally {
        inFlightRef.current = false;
        if (myId === requestIdRef.current) setIsLoading(false);
      }
      if (outcome === 'retry') await loadNextImageRef.current();
    },
    [applyNextResult],
  );

  /**
   * `<img>`/`<video>` の `onError` や、`error`/`rootUnavailable` 通知後の自動
   * 再試行から呼ぶ（#65レビュー質問決定）。直近に呼んだ方向（`lastDirectionRef`）を
   * 引き継いで続行する: 「前へ」で戻っている途中に `onError` になった場合は
   * `loadPreviousImage` でさらに戻り、通常の前進中（初期値含む）は `loadNextImage`
   * で次へ進む。
   */
  const continueInLastDirection = useCallback(async () => {
    if (lastDirectionRef.current === 'previous') {
      await loadPreviousImageRef.current();
    } else {
      await loadNextImageRef.current();
    }
  }, []);

  /**
   * `<img>`/`<video>` の `onError`、または見張りの発動から呼ぶ（#120）。
   * 順序は「表示回数の取り消し → 失敗の記録・計数 → 次へ」（#65: undo完了前に次の
   * get_next_imageが走ると取り消しがパス不一致で無視されるため）。取り消しの待ち中に
   * 手動で別の画像へ移っていたら（古い失敗）、計数も次への進行もしない（正常な画像を
   * 消さない）。
   *
   * 失敗セットへの記録は原因で分ける: `error`（onError=本当に読めない）は、鮮度チェックの
   * 結果に関わらず（undo待ち中にユーザーが先へ進んでいても、そのファイルが壊れている
   * 事実は変わらないので）記録する。`watchdog`（読込が遅いだけかもしれない: 遅いNAS・
   * loadeddata に10秒超かかる大きな動画）は記録しない。同じパスが再び当たったらもう一度
   * 試す。連続失敗の計数には両方入る（成功で0に戻るので「連続して見張りが発動」の時だけ
   * 積み上がる）。失敗セットに入らないので全件破損の判定にも使われない。
   */
  const handleMediaFailure = useCallback(
    async (path: string, cause: MediaFailureCause = 'error') => {
      clearWatchdog();
      if (cause === 'error') failedPathsRef.current.add(path);
      const startedAt = Date.now();
      try {
        await undoDisplayCount(path);
      } catch (err) {
        console.error('Failed to undo display count:', err);
      }
      const took = Date.now() - startedAt;
      if (took > UNDO_SLOW_WARN_MS) {
        console.warn(`[sss] undo_display_count took ${took}ms (slow backend / DB lock?)`, { path });
      }
      if (currentPathRef.current !== path) return; // 古い失敗
      if (!registerMediaFailure()) return;
      if (inFlightRef.current) {
        console.warn('[sss] media failure: next navigation ignored, another one is in flight', {
          path,
        });
      }
      await continueInLastDirection();
    },
    [clearWatchdog, registerMediaFailure, continueInLastDirection],
  );
  handleMediaFailureRef.current = handleMediaFailure;

  /**
   * 連続失敗/全件破損の案内からの「続ける」（#120）。一時的な失敗（NAS瞬断・WebViewの
   * 一時的なデコード失敗）で正常な写真が失敗セットに入ったままになる副作用を解くため、
   * 失敗セットを空にして次の画像から試し直す。
   */
  const resumeAfterFailures = useCallback(async () => {
    // 別のナビゲーションが進行中だと loadNextImage は黙って無視され、notice だけ消えて
    // 黒画面＋案内なしになってしまう。進行中は何も変えず案内を残す（もう一度押せる）。
    if (inFlightRef.current) return;
    failedPathsRef.current.clear();
    mediaFailureStreakRef.current = 0;
    setNotice(null);
    await loadNextImageRef.current();
  }, []);

  /**
   * 初回画像読み込み。#65: 以前は `autoPlay` 引数で内部の `isPlaying` を
   * 直接trueにしていたが、`isPlaying` は呼び出し側の派生値になったため、
   * ここでは単に最初の画像を読み込むだけでよい（再生が始まるかどうかは
   * 呼び出し側のフラグ次第。問題4の根本修正）。
   */
  const initialize = useCallback(async () => {
    // #120: 再スキャン等で呼ばれる。ファイルが直った可能性があるので失敗記録を捨てる。
    failedPathsRef.current.clear();
    mediaFailureStreakRef.current = 0;
    clearWatchdog();
    clearMediaSkipToast();
    await loadNextImage();
  }, [loadNextImage, clearWatchdog, clearMediaSkipToast]);

  // isPlaying の変化（外部からの一時停止/再開）に応じてタイマーを止める/
  // 残り時間から再開する。動画は自走するのでここでは何もしない。
  useEffect(() => {
    if (isCurrentVideo || !currentImage) return;
    if (isPlaying) {
      if (remainingMsRef.current > 0) {
        startAdvanceTimer(() => {
          void loadNextImageRef.current();
        });
      }
    } else {
      pauseAdvanceTimer();
    }
    // currentImage/isCurrentVideo は「メディアが変わった」検知用ではなく、
    // 「動画中は何もしない」ガード用なのでdepsに含めない
    // （メディア変更時のタイマー初期化はresetTimerForNewMedia/handleMediaReadyが担当）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // アンマウント時にタイマーを確実に破棄する。
  useEffect(() => {
    return () => {
      clearAdvanceTimer();
      window.clearTimeout(mediaToastTimerRef.current);
      window.clearTimeout(watchdogTimerRef.current);
    };
  }, [clearAdvanceTimer]);

  // #65レビューS3/S4: 一時的な通信断（`error`）やフォルダ接続不可
  // （`rootUnavailable`）は、ユーザー操作を待たず表示間隔ごとに自動で
  // 再試行する（`rootUnavailable`の文言「再接続をお待ちください...」を実挙動に
  // 一致させる）。直近の方向（`continueInLastDirection`）で続行し、まだ同じ
  // 状態が続いていれば次のnoticeが新しいタイマーをまた張る形で繰り返す。
  //
  // #65レビュー2巡目S9(must): `isPlaying`を見ずに動いていたため、一時停止中・
  // 設定画面表示中（＝呼び出し側でisPlayingをfalseにしている間）も裏で
  // 自動再試行が進んでしまっていた。一時停止中は再試行せず、再開時にこの
  // effectがisPlayingの変化をdepsで拾って（notice側は変わっていなくても）
  // 新しいタイマーを張り直す形で再開する。
  useEffect(() => {
    if (!isPlaying) return;
    if (notice?.kind !== 'error' && notice?.kind !== 'rootUnavailable') return;
    const timer = window.setTimeout(() => {
      void continueInLastDirection();
    }, intervalRef.current);
    return () => window.clearTimeout(timer);
  }, [notice, isPlaying, continueInLastDirection]);

  return {
    currentImage,
    displayToken,
    isLoading,
    notice,
    mediaSkipToast,
    handleMediaFailure,
    resumeAfterFailures,
    progressPercent,
    progressDurationMs,
    loadNextImage,
    loadPreviousImage,
    jumpTo,
    continueInLastDirection,
    initialize,
    handleMediaReady,
  };
}
