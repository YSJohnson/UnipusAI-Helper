import { motion, useReducedMotion } from 'framer-motion';
import type { ReactNode } from 'react';
import { EASE } from '../lib/animation';

interface SlideProps {
  id: string;
  index: number;
  enabled: boolean;
  active: boolean;
  children: ReactNode;
  className?: string;
  labelledBy?: string;
}

export function Slide({
  id,
  index,
  enabled,
  active,
  children,
  className = '',
  labelledBy,
}: SlideProps) {
  const reduceMotion = useReducedMotion();
  const visible = !enabled || active || reduceMotion;

  return (
    <div
      id={id}
      data-slide={index}
      aria-labelledby={labelledBy}
      className={`slide-frame ${className}`}
    >
      <motion.div
        initial={false}
        animate={
          reduceMotion
            ? undefined
            : {
                opacity: visible ? 1 : 0.25,
                y: visible ? 0 : 12,
              }
        }
        transition={{ duration: 0.38, ease: EASE }}
        className="w-full"
      >
        {children}
      </motion.div>
    </div>
  );
}
