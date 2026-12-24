// @vitest-environment jsdom
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Filmstrip } from './Filmstrip';

const getTimeline = vi.fn();
const getThumbnail = vi.fn();
vi.mock('../lib/tauri', () => ({
  getTimeline: (...a: unknown[]) => getTimeline(...a),
  getThumbnail: (...a: unknown[]) => getThumbnail(...a),
}));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (p: string) => p }));

const item = (index: number, extra: object = {}) => ({
  index,
  path: `/p/${index}.jpg`,
  isVideo: false,
  excluded: false,
  ...extra,
});

const props = () => ({
  active: true,
  refreshKey: '1',
  onJump: vi.fn(),
  onMouseEnter: vi.fn(),
  onMouseLeave: vi.fn(),
});

describe('Filmstrip (#183)', () => {
  beforeEach(() => {
    getThumbnail.mockResolvedValue({ kind: 'video' });
    getTimeline.mockResolvedValue({
      total: 4,
      current: 1,
      items: [item(0), item(1), item(2), item(3, { excluded: true })],
    });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('marks the current item, names each one, and hides excluded content', async () => {
    const { container } = render(<Filmstrip {...props()} />);
    const current = await screen.findByRole('button', { name: '1.jpg' });
    expect(current.getAttribute('aria-current')).toBe('true');
    expect(current.getAttribute('title')).toBe('1.jpg');
    expect(screen.queryByRole('button', { name: '3.jpg' })).toBeNull();
    expect(container.querySelector('[data-excluded]')).not.toBeNull();
  });

  it('jumps on click except for the current item, then reloads', async () => {
    const p = props();
    render(<Filmstrip {...p} />);
    fireEvent.click(await screen.findByRole('button', { name: '1.jpg' }));
    expect(p.onJump).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '2.jpg' }));
    expect(p.onJump).toHaveBeenCalledWith(2, '/p/2.jpg');
    await waitFor(() => expect(getTimeline).toHaveBeenCalledTimes(2));
  });

  it('does not fetch while hidden', () => {
    const { container } = render(<Filmstrip {...props()} active={false} />);
    expect(getTimeline).not.toHaveBeenCalled();
    expect(container.firstChild).toBeNull();
  });

  it('refetches when the displayed image changes', async () => {
    const p = props();
    const { rerender } = render(<Filmstrip {...p} />);
    await screen.findByRole('button', { name: '1.jpg' });
    rerender(<Filmstrip {...p} refreshKey="2" />);
    await waitFor(() => expect(getTimeline).toHaveBeenCalledTimes(2));
  });

  it('a mouse drag scrolls without jumping', async () => {
    const p = props();
    render(<Filmstrip {...p} />);
    const target = await screen.findByRole('button', { name: '2.jpg' });
    fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, clientX: 100 }));
    fireEvent(window, new MouseEvent('pointermove', { clientX: 20 }));
    fireEvent(window, new MouseEvent('pointerup'));
    fireEvent.click(target);
    expect(p.onJump).not.toHaveBeenCalled();
    // ドラッグの印は残らない（次の Enter/Space は効く）
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.click(target);
    expect(p.onJump).toHaveBeenCalledTimes(1);
  });

  it('has a single tab stop and moves it with the arrow keys, skipping excluded', async () => {
    getTimeline.mockResolvedValue({
      total: 4,
      current: 1,
      items: [item(0), item(1), item(2, { excluded: true }), item(3)],
    });
    const { container } = render(<Filmstrip {...props()} />);
    const stops = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .filter((b) => b.tabIndex === 0)
        .map((b) => b.dataset.index);
    const current = await screen.findByRole('button', { name: '1.jpg' });
    expect(stops()).toEqual(['1']);
    current.focus();
    fireEvent.keyDown(current, { key: 'ArrowRight' });
    await waitFor(() => expect(document.activeElement?.getAttribute('data-index')).toBe('3'));
    expect(stops()).toEqual(['3']);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    await waitFor(() => expect(document.activeElement).toBe(current));
    expect(stops()).toEqual(['1']);
  });
});

describe('Filmstrip focus across updates (#183)', () => {
  it('moves focus to the new current item when the content changes under it', async () => {
    const at = (current: number) => ({
      total: 3,
      current,
      items: [0, 1, 2].map((i) => item(i)),
    });
    getTimeline.mockResolvedValue(at(0));
    const p = props();
    const { rerender } = render(<Filmstrip {...p} refreshKey="a" />);
    const first = await screen.findByRole('button', { name: '0.jpg' });
    first.focus();
    getTimeline.mockResolvedValue(at(1));
    rerender(<Filmstrip {...p} refreshKey="b" />);
    await waitFor(() => expect(document.activeElement?.getAttribute('data-index')).toBe('1'));
  });
});

describe('Filmstrip focus lost by scrolling away (#183)', () => {
  it('reports the focus as gone when the focused item is no longer rendered', async () => {
    getTimeline.mockImplementation((start: number | null, count: number) =>
      Promise.resolve({
        total: 1000,
        current: 0,
        items: Array.from({ length: count }, (_, i) => item((start ?? 0) + i)),
      }),
    );
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
    const onFocusChange = vi.fn();
    render(<Filmstrip {...props()} onFocusChange={onFocusChange} />);
    const first = await screen.findByRole('button', { name: '0.jpg' });
    first.focus();
    onFocusChange.mockClear();
    const scroller = first.closest<HTMLElement>('[data-overlay="filmstrip"]')!;
    Object.defineProperty(scroller, 'scrollLeft', { value: 500 * 68, writable: true });
    fireEvent.scroll(scroller);
    await waitFor(() => expect(first.isConnected).toBe(false));
    await waitFor(() => expect(onFocusChange).toHaveBeenLastCalledWith(false));
    width.mockRestore();
  });
});
