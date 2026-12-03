import { MotionConfig } from 'framer-motion';
import { LightboxProvider } from './components/Lightbox';
import { HeroSection } from './components/HeroSection';
import { BentoArchitecture } from './components/BentoArchitecture';
import { InteractiveLabs } from './components/InteractiveLabs';
import { QuestionMatrix } from './components/QuestionMatrix';
import { InstallGuide } from './components/InstallGuide';
import { EditionComparison } from './components/EditionComparison';
import { FaqSection } from './components/FaqSection';
import { Footer } from './components/Footer';
import { ScrollProgressBar } from './components/ScrollReveal';
import { Slide } from './components/Slide';
import { SlideNavDots } from './components/SlideNavDots';
import { useFullPageScroll } from './hooks/useFullPageScroll';

export default function App() {
  const { activeIndex, goToSlide, enabled } = useFullPageScroll();

  return (
    <MotionConfig reducedMotion="user">
      <LightboxProvider>
        <div id="top" className="min-h-[100dvh] overflow-x-clip bg-white text-[#0A0A0C]">
          <ScrollProgressBar />
          <a
            href="#hero"
            className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[110] focus:rounded-lg focus:border focus:border-[#0F172A]/12 focus:bg-white focus:px-4 focus:py-2 focus:text-[14px] focus:font-medium focus:text-[#0A0A0C]"
          >
            跳到主要内容
          </a>

          <main>
            <Slide
              id="hero"
              index={0}
              enabled={enabled}
              active={activeIndex === 0}
              className="light-hero-bg"
              labelledBy="hero-title"
            >
              <HeroSection onNavigate={goToSlide} />
            </Slide>

            <Slide
              id="architecture"
              index={1}
              enabled={enabled}
              active={activeIndex === 1}
              className="light-tint-bg border-t border-[#0F172A]/[0.06]"
              labelledBy="architecture-title"
            >
              <BentoArchitecture />
            </Slide>

            <Slide
              id="labs"
              index={2}
              enabled={enabled}
              active={activeIndex === 2}
              className="border-t border-[#0F172A]/[0.06] bg-white"
              labelledBy="labs-title"
            >
              <InteractiveLabs />
            </Slide>

            <Slide
              id="questions"
              index={3}
              enabled={enabled}
              active={activeIndex === 3}
              className="light-tint-bg border-t border-[#0F172A]/[0.06]"
              labelledBy="questions-title"
            >
              <QuestionMatrix />
            </Slide>

            <Slide
              id="install"
              index={4}
              enabled={enabled}
              active={activeIndex === 4}
              className="border-t border-[#0F172A]/[0.06] bg-white"
              labelledBy="install-title"
            >
              <InstallGuide />
            </Slide>

            <Slide
              id="compare"
              index={5}
              enabled={enabled}
              active={activeIndex === 5}
              className="light-tint-bg border-t border-[#0F172A]/[0.06]"
              labelledBy="compare-title"
            >
              <EditionComparison />
            </Slide>

            <Slide
              id="faq"
              index={6}
              enabled={enabled}
              active={activeIndex === 6}
              className="border-t border-[#0F172A]/[0.06] bg-white"
              labelledBy="faq-title"
            >
              <FaqSection />
              <Footer />
            </Slide>
          </main>

          <SlideNavDots activeIndex={activeIndex} onSelect={goToSlide} />
        </div>
      </LightboxProvider>
    </MotionConfig>
  );
}
