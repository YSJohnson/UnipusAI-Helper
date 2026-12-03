import { useCallback, useEffect, useRef, useState } from 'react';

const SLIDE_SELECTOR = '[data-slide]';
const THROTTLE_MS = 620;
const MIN_WIDTH = 1024;
const MIN_HEIGHT = 680;

function slideElements() {
  return Array.from(
    document.querySelectorAll<HTMLElement>(SLIDE_SELECTOR),
  ).sort(
    (a, b) =>
      Number(a.dataset.slide ?? 0) - Number(b.dataset.slide ?? 0),
  );
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function viewportAllowsFullPage() {
  return (
    window.innerWidth >= MIN_WIDTH && window.innerHeight >= MIN_HEIGHT
  );
}

function eventTargetElement(target: EventTarget | null) {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

/** Is there a nested scroller between the target and the page that can still
 *  consume this gesture? If yes the wheel event must be left alone. */
function canScrollInside(target: EventTarget | null, deltaY: number) {
  let node = eventTargetElement(target);
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const scrollable =
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight + 1;

    if (scrollable) {
      const atTop = node.scrollTop <= 1;
      const atBottom =
        node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      if (deltaY > 0 ? !atBottom : !atTop) return true;
    }
    node = node.parentElement;
  }
  return false;
}

function modalIsOpen() {
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"], .lightbox-backdrop',
    ),
  );
}

export function useFullPageScroll() {
  const [activeIndex, setActiveIndex] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const activeRef = useRef(0);
  const lockUntilRef = useRef(0);
  const rafRef = useRef(0);

  const setActive = useCallback((index: number) => {
    if (activeRef.current === index) return;
    activeRef.current = index;
    setActiveIndex(index);
  }, []);

  const syncActive = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0;
      const slides = slideElements();
      if (!slides.length) return;
      let nearest = 0;
      let distance = Number.POSITIVE_INFINITY;
      slides.forEach((slide, index) => {
        const top = Math.abs(slide.getBoundingClientRect().top);
        if (top < distance) {
          distance = top;
          nearest = index;
        }
      });
      setActive(nearest);
    });
  }, [setActive]);

  const goToSlide = useCallback(
    (index: number) => {
      const slides = slideElements();
      if (!slides.length) return;
      const next = Math.max(0, Math.min(slides.length - 1, index));
      const slide = slides[next];
      if (!slide) return;

      setActive(next);
      lockUntilRef.current = Date.now() + THROTTLE_MS;
      const top = Math.max(0, slide.getBoundingClientRect().top + window.scrollY);
      window.scrollTo({
        top,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    },
    [setActive],
  );

  useEffect(() => {
    const onResize = () => {
      const next = viewportAllowsFullPage();
      setEnabled(next);
      if (next) syncActive();
    };
    onResize();
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, [syncActive]);

  // Always track active section on scroll (including mobile / tablet)
  useEffect(() => {
    const onScroll = () => syncActive();
    window.addEventListener('scroll', onScroll, { passive: true });
    syncActive();
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [syncActive]);

  useEffect(() => {
    if (!enabled) return;

    const onWheel = (event: WheelEvent) => {
      if (!viewportAllowsFullPage()) return;
      if (event.ctrlKey || event.metaKey) return;
      if (event.deltaY === 0) return;
      if (modalIsOpen()) return;
      if (canScrollInside(event.target, event.deltaY)) return;

      event.preventDefault();

      if (Date.now() < lockUntilRef.current) return;
      const direction = event.deltaY > 0 ? 1 : -1;
      const slides = slideElements();
      const next = activeRef.current + direction;
      if (next < 0 || next >= slides.length) return;

      lockUntilRef.current = Date.now() + THROTTLE_MS;
      goToSlide(next);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!viewportAllowsFullPage()) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (modalIsOpen()) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      ) {
        return;
      }

      const direction =
        event.key === 'ArrowDown' || event.key === 'PageDown'
          ? 1
          : event.key === 'ArrowUp' || event.key === 'PageUp'
            ? -1
            : 0;

      if (!direction) return;
      if (canScrollInside(event.target, direction)) return;

      event.preventDefault();
      if (Date.now() < lockUntilRef.current) return;

      const next = activeRef.current + direction;
      const slides = slideElements();
      if (next < 0 || next >= slides.length) return;

      lockUntilRef.current = Date.now() + THROTTLE_MS;
      goToSlide(next);
    };

    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled, goToSlide]);

  return { activeIndex, goToSlide, enabled };
}
