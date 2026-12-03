import { useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowUpRight, Download, Menu, X } from 'lucide-react';
import { BrandMark, GitHubIcon } from './BrandMark';
import { navItems, site } from '../data/siteData';

interface NavbarProps {
  activeSlide: number;
  onNavigate: (index: number) => void;
}

export function Navbar({ activeSlide, onNavigate }: NavbarProps) {
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        setScrolled(window.scrollY > 16);
        frame = 0;
      });
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        headerRef.current &&
        event.target instanceof Node &&
        !headerRef.current.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth >= 1024) setMenuOpen(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const navigate = (
    event: MouseEvent<HTMLAnchorElement>,
    index: number,
    href: string,
  ) => {
    event.preventDefault();
    setMenuOpen(false);
    onNavigate(index);
    window.history.replaceState(null, '', href);
  };

  return (
    <header
      ref={headerRef}
      className="fixed inset-x-0 top-0 z-50 px-3 pt-2.5 sm:px-6 sm:pt-3"
    >
      <motion.nav
        initial={{ opacity: 0, y: -12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
        aria-label="站点主导航"
        className={`nav-shell relative mx-auto flex w-full max-w-[1200px] items-center rounded-2xl transition-[height] duration-300 ${
          scrolled ? 'h-13 pr-2 pl-3 sm:h-14 sm:pr-2.5 sm:pl-4' : 'h-14 pr-2 pl-3 sm:h-[60px] sm:pr-3 sm:pl-4'
        }`}
      >
        <a
          href="#hero"
          onClick={(event) => navigate(event, 0, '#hero')}
          className="group flex shrink-0 items-center gap-2 rounded-lg sm:gap-2.5"
          aria-label="UnipusAI-Helper 回到首页"
        >
          <BrandMark className="h-7 w-7 shrink-0 transition-transform duration-200 group-hover:scale-105 sm:h-8 sm:w-8" />
          <span className="text-[15px] font-bold tracking-[-0.02em] text-[#0A0A0C] sm:text-[16px]">
            UnipusAI-Helper
          </span>
          <span className="hidden rounded-md bg-[#EEF4FF] px-1.5 py-0.5 font-mono text-[11.5px] font-semibold text-[#0055DD] min-[375px]:inline-flex sm:text-[12px]">
            {site.version}
          </span>
        </a>

        <nav
          className="absolute left-1/2 hidden -translate-x-1/2 items-center gap-1 lg:flex"
          aria-label="页面章节"
        >
          {navItems.map((item, index) => {
            const slideIndex = index + 1;
            const active = activeSlide === slideIndex;
            return (
              <a
                key={item.href}
                href={item.href}
                onClick={(event) => navigate(event, slideIndex, item.href)}
                aria-current={active ? 'page' : undefined}
                className={`relative rounded-xl px-3.5 py-1.5 text-[14px] font-semibold transition-colors duration-150 ${
                  active
                    ? 'text-[#0066FF]'
                    : 'text-[#475569] hover:text-[#0A0A0C]'
                }`}
              >
                {active ? (
                  <motion.span
                    layoutId="nav-active-pill"
                    transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                    className="absolute inset-0 -z-10 rounded-xl bg-[#EEF4FF] ring-1 ring-[#0066FF]/20"
                  />
                ) : null}
                {item.label}
              </a>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <a
            href={site.repoUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="hidden h-9 items-center gap-1.5 rounded-xl px-3 text-[14px] font-medium text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#0A0A0C] md:inline-flex"
            aria-label="在 GitHub 查看源码"
          >
            <GitHubIcon className="h-4 w-4" />
            <span>GitHub</span>
          </a>

          <a
            href={site.installUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="primary-button btn-shine inline-flex h-8.5 items-center gap-1 rounded-xl px-3 text-[13px] font-semibold sm:h-9 sm:gap-1.5 sm:px-4 sm:text-[14px]"
          >
            <Download className="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={2} />
            <span className="sm:hidden">安装</span>
            <span className="hidden sm:inline">立即安装</span>
          </a>

          <button
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            aria-label={menuOpen ? '关闭菜单' : '打开菜单'}
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[#334155] transition-colors hover:bg-[#F1F5F9] lg:hidden"
          >
            {menuOpen ? (
              <X className="h-5 w-5" strokeWidth={1.75} />
            ) : (
              <Menu className="h-5 w-5" strokeWidth={1.75} />
            )}
          </button>
        </div>
      </motion.nav>

      <AnimatePresence initial={false}>
        {menuOpen && (
          <motion.div
            key="mobile-scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 -z-10 bg-[#0F172A]/20 backdrop-blur-xs lg:hidden"
            aria-hidden="true"
            onClick={() => setMenuOpen(false)}
          />
        )}
        {menuOpen && (
          <motion.div
            key="mobile-menu"
            id="mobile-navigation"
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.98 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="mx-auto mt-2 w-full max-w-[1200px] overflow-hidden rounded-2xl border border-[#0F172A]/10 bg-white p-3 shadow-xl lg:hidden"
          >
            <div className="flex flex-col gap-1">
              {navItems.map((item, index) => {
                const active = activeSlide === index + 1;
                return (
                  <a
                    key={item.href}
                    href={item.href}
                    onClick={(event) => navigate(event, index + 1, item.href)}
                    className={`flex h-11 items-center justify-between rounded-xl px-4 text-[15px] font-semibold ${
                      active
                        ? 'bg-[#EEF4FF] text-[#0066FF]'
                        : 'text-[#334155] hover:bg-[#F8FAFC]'
                    }`}
                  >
                    {item.label}
                    <ArrowUpRight className="h-4 w-4 text-[#94A3B8]" />
                  </a>
                );
              })}
            </div>
            <div className="mt-3 flex items-center gap-2 border-t border-[#0F172A]/8 pt-3">
              <a
                href={site.repoUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border border-[#CBD5E1] bg-white px-4 text-[14px] font-semibold text-[#0A0A0C]"
              >
                <GitHubIcon className="h-4 w-4" />
                源码
              </a>
              <a
                href={site.installUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="primary-button flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl px-4 text-[14px] font-semibold"
              >
                <Download className="h-4 w-4" strokeWidth={2} />
                立即安装脚本
              </a>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}
