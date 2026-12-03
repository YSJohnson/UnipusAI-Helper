import { useRef, type ReactNode } from 'react';
import {
  motion,
  useReducedMotion,
  useScroll,
  useSpring,
  useTransform,
} from 'framer-motion';

type ScrollRevealVariant = 'section' | 'card';

const OFFSETS: Record<
  ScrollRevealVariant,
  [`start ${number}%`, `start ${number}%`]
> = {
  section: ['start 95%', 'start 55%'],
  card: ['start 100%', 'start 60%'],
};

interface ScrollRevealProps {
  children: ReactNode;
  className?: string;
  variant?: ScrollRevealVariant;
}

/**
 * Apple-style scroll-linked choreography: the element fades, lifts and scales
 * with the scroll position instead of snapping in once. The spring smooths
 * wheel/touch input; reduced-motion users get the final state immediately.
 */
export function ScrollReveal({
  children,
  className,
  variant = 'section',
}: ScrollRevealProps) {
  const ref = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: OFFSETS[variant],
  });
  const smoothProgress = useSpring(scrollYProgress, {
    stiffness: 170,
    damping: 28,
    mass: 0.35,
  });
  const opacity = useTransform(smoothProgress, [0, 1], [0.15, 1]);
  const y = useTransform(smoothProgress, [0, 1], [28, 0]);
  const scale = useTransform(smoothProgress, [0, 1], [0.98, 1]);

  return (
    <motion.div
      ref={ref}
      className={`[will-change:transform,opacity] ${className ?? ''}`}
      style={reduceMotion ? undefined : { opacity, y, scale }}
    >
      {children}
    </motion.div>
  );
}

/** A 2px Apple-blue progress line pinned to the very top of the page. */
export function ScrollProgressBar() {
  const { scrollYProgress } = useScroll();
  const smoothProgress = useSpring(scrollYProgress, {
    stiffness: 170,
    damping: 28,
    mass: 0.35,
  });

  return (
    <motion.div
      aria-hidden="true"
      className="fixed inset-x-0 top-0 z-[90] h-[2px] origin-left bg-[#0066FF]"
      style={{ scaleX: smoothProgress }}
    />
  );
}
