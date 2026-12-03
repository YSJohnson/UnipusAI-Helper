import { Download } from 'lucide-react';
import { site } from '../data/siteData';
import { GitHubIcon } from './BrandMark';
import { handleSpotlightMove } from '../lib/spotlight';

export function Footer() {
  return (
    <footer className="mt-8 w-full">
      <div className="mx-auto w-full max-w-[1160px] px-4 sm:px-6">
        {/* Luminous Bright-White Sapphire Finale Card */}
        <div
          onMouseMove={handleSpotlightMove}
          className="unslop-card relative flex flex-col items-center justify-between gap-5 border-[#BFDBFE] p-6 sm:flex-row sm:gap-6 sm:p-8 sm:px-10"
          style={{
            background:
              'radial-gradient(ellipse 68% 90% at 15% 0%, rgba(0, 102, 255, 0.12) 0%, transparent 62%), radial-gradient(ellipse 56% 85% at 88% 100%, rgba(14, 165, 233, 0.12) 0%, transparent 64%), #FFFFFF',
          }}
        >
          <div
            className="animate-shimmer-bar pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#0066FF] via-[#0EA5E9] to-[#10B981]"
            aria-hidden="true"
          />

          <div className="text-center sm:text-left">
            <h3 className="text-[28px] font-bold tracking-[-0.03em] text-[#0A0A0C] sm:text-[36px]">
              现在就
              <span className="bg-gradient-to-r from-[#0055FF] to-[#0EA5E9] bg-clip-text text-transparent">
                开始
              </span>
            </h3>
          </div>

          <div className="flex w-full flex-col items-center justify-center gap-2.5 sm:w-auto sm:flex-row sm:flex-wrap sm:gap-3">
            <a
              href={site.installUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="primary-button btn-shine inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl px-6 text-[15px] font-semibold sm:w-auto"
            >
              <Download className="h-4.5 w-4.5" strokeWidth={2} />
              一键安装 {site.version} (.user.js)
            </a>
            <a
              href={site.repoUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-[#CBD5E1] bg-white px-5 text-[15px] font-semibold text-[#0A0A0C] shadow-xs transition hover:border-[#0066FF]/45 hover:text-[#0066FF] sm:w-auto"
            >
              <GitHubIcon className="h-4.5 w-4.5" />
              GitHub 仓库
            </a>
          </div>
        </div>

        {/* Minimal Closing Notice */}
        <p className="mt-6 text-center text-[13px] text-[#64748B]">
          仅供学习研究使用，请遵守学校与课程平台规范
        </p>
      </div>
    </footer>
  );
}
