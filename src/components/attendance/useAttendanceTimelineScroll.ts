import { useCallback, useLayoutEffect, useRef } from "react";

type Position = { id: string | null; offset: number; top: number; following: boolean };
const followDistance = 80;

function capture(viewport: HTMLDivElement): Position {
  const top = viewport.getBoundingClientRect().top;
  // Find the first intersecting child without scanning a long message history.
  let low = 0;
  let high = viewport.children.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (viewport.children[middle].getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  const child = viewport.children[low];
  const message = child?.hasAttribute("data-message-id") ? child : child?.nextElementSibling;
  return {
    id: message?.getAttribute("data-message-id") ?? null,
    offset: (message?.getBoundingClientRect().top ?? top) - top,
    top: viewport.scrollTop,
    following: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= followDistance
  };
}

export function useAttendanceTimelineScroll(conversationId: string | undefined,
  messages: ReadonlyArray<{ id: string }> | undefined, mobileOpen: boolean, loadOlder?: () => void) {
  const viewport = useRef<HTMLDivElement>(null);
  const position = useRef<Position | null>(null);
  const previous = useRef<{ conversationId: string | undefined; first: string | undefined; last: string | undefined;
    mobileOpen: boolean } | null>(null);
  const onScroll = useCallback(() => {
    const element = viewport.current;
    if (!element?.clientHeight) return;
    const oldTop = position.current?.top ?? 0;
    position.current = capture(element);
    if (element.scrollTop < oldTop && element.scrollTop <= followDistance) loadOlder?.();
  }, [loadOlder]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element?.clientHeight) return;
    const first = messages?.[0]?.id;
    const last = messages?.at(-1)?.id;
    const old = previous.current;
    const saved = position.current;
    const opening = !old || old.conversationId !== conversationId || mobileOpen && !old.mobileOpen;
    const prepended = Boolean(old?.first && old.first !== first && messages?.some(row => row.id === old.first));
    if (opening || !saved || !prepended && saved.following && old.last !== last) {
      element.scrollTop = element.scrollHeight;
    } else if (saved.id) {
      const anchor = element.querySelector(`[data-message-id="${CSS.escape(saved.id)}"]`);
      if (anchor) element.scrollTop += anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset;
      else element.scrollTop = saved.top;
    }
    previous.current = { conversationId, first, last, mobileOpen };
    position.current = capture(element);
  }, [conversationId, messages, mobileOpen]);

  return { viewport, onScroll };
}
