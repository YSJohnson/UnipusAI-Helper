import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { SPRING } from '../lib/animation';

export interface LightboxImage {
  src: string;
  alt: string;
  caption: string;
}

export type OpenImage = (
  src: string,
  alt: string,
  caption: string,
  gallery?: readonly LightboxImage[],
  index?: number,
) => void;

interface LightboxContextValue {
  openImage: OpenImage;
}

const LightboxContext = createContext<LightboxContextValue | null>(null);

export function useLightbox(): LightboxContextValue {
  const context = useContext(LightboxContext);
  if (!context) {
    throw new Error('useLightbox must be used inside <LightboxProvider>');
  }
  return context;
}

interface LightboxView {
  images: LightboxImage[];
  index: number;
}

function LightboxDialog({
  view,
  onClose,
  onStep,
}: {
  view: LightboxView | null;
  onClose: () => void;
  onStep: (delta: number) => void;
}) {
  const open = view !== null;
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const imageCount = view?.images.length ?? 0;

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 40);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key === 'ArrowLeft' && imageCount > 1) onStep(-1);
      if (event.key === 'ArrowRight' && imageCount > 1) onStep(1);
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(focusTimer);
      previousFocusRef.current?.focus();
    };
  }, [open, imageCount, onClose, onStep]);

  if (typeof document === 'undefined') return null;

  const current = view?.images[view.index];

  return createPortal(
    <AnimatePresence>
      {open && current ? (
        <motion.div
          className="lightbox-backdrop fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-8"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.22 }}
          role="dialog"
          aria-modal="true"
          aria-label={`${current.caption} 图片预览`}
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.94, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={SPRING}
            className="relative flex max-h-[92vh] w-full max-w-[94vw] flex-col items-center"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="relative flex max-h-[82vh] max-w-full items-center justify-center">
              <img
                src={current.src}
                alt={current.alt}
                draggable={false}
                className="max-h-[82vh] max-w-[92vw] select-none rounded-[14px] bg-white object-contain shadow-[0_40px_120px_-36px_rgba(0,0,0,0.78)]"
              />

              {imageCount > 1 ? (
                <>
                  <button
                    type="button"
                    onClick={() => onStep(-1)}
                    aria-label="上一张图片"
                    className="absolute top-1/2 -left-3 inline-flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/[0.16] bg-black/[0.45] text-white backdrop-blur-xl transition-colors hover:bg-black/70 sm:-left-14"
                  >
                    <ChevronLeft className="h-5 w-5" strokeWidth={1.75} />
                  </button>
                  <button
                    type="button"
                    onClick={() => onStep(1)}
                    aria-label="下一张图片"
                    className="absolute top-1/2 -right-3 inline-flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/[0.16] bg-black/[0.45] text-white backdrop-blur-xl transition-colors hover:bg-black/70 sm:-right-14"
                  >
                    <ChevronRight className="h-5 w-5" strokeWidth={1.75} />
                  </button>
                </>
              ) : null}
            </div>

            <div className="mt-4 flex w-full max-w-[92vw] flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-center text-white/[0.82]">
              <span className="text-[13px] font-medium">{current.caption}</span>
              {imageCount > 1 && view ? (
                <span className="text-[13px] tracking-[0.04em] text-white/[0.52]">
                  {view.index + 1} / {imageCount}
                </span>
              ) : null}
            </div>
          </motion.div>

          <button
            ref={closeRef}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
            aria-label="关闭图片预览"
            className="absolute top-5 right-5 inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/[0.16] bg-black/[0.55] text-white backdrop-blur-xl transition-colors hover:bg-black/80"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

export function LightboxProvider({ children }: { children: ReactNode }) {
  const [view, setView] = useState<LightboxView | null>(null);

  const openImage = useCallback<OpenImage>(
    (src, alt, caption, gallery, index = 0) => {
      const images =
        gallery && gallery.length > 0
          ? gallery.map((image) => ({ ...image }))
          : [{ src, alt, caption }];
      const safeIndex = Math.min(
        Math.max(0, index),
        Math.max(0, images.length - 1),
      );
      setView({ images, index: safeIndex });
    },
    [],
  );

  const close = useCallback(() => setView(null), []);

  const step = useCallback((delta: number) => {
    setView((current) => {
      if (!current || current.images.length < 2) return current;
      const next =
        (current.index + delta + current.images.length) %
        current.images.length;
      return { ...current, index: next };
    });
  }, []);

  return (
    <LightboxContext.Provider value={{ openImage }}>
      {children}
      <LightboxDialog view={view} onClose={close} onStep={step} />
    </LightboxContext.Provider>
  );
}
