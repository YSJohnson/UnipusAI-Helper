import { Ellipsis, Lock, RotateCw } from 'lucide-react';
import { Workbench } from './workbench/Workbench';
import { site } from '../data/siteData';

/**
 * The hero's only visual: a quiet browser viewport with the real, playable
 * frosted workbench floating above a softly blurred U 校园 page.
 */
export function InteractiveWorkbench() {
  return (
    <div className="relative w-full">
      <div className="browser-shell">
        <div className="browser-chrome" aria-hidden="true">
          <span className="traffic-lights">
            <span className="traffic-light traffic-light--red" />
            <span className="traffic-light traffic-light--amber" />
            <span className="traffic-light traffic-light--green" />
          </span>
          <div className="browser-address flex-1">
            <Lock className="h-3 w-3 shrink-0" strokeWidth={2} />
            <span>{site.demoCourseUrl}</span>
          </div>
          <div className="hidden shrink-0 items-center gap-3 text-muted sm:flex">
            <RotateCw className="h-3.5 w-3.5" strokeWidth={1.75} />
            <Ellipsis className="h-4 w-4" strokeWidth={1.75} />
          </div>
        </div>

        <div className="browser-scene">
          <div
            className="pointer-events-none absolute inset-0 overflow-hidden select-none"
            aria-hidden="true"
          >
            <div className="absolute top-[18px] left-[22px] w-[62%] max-w-[390px] opacity-[0.7] blur-[4px] saturate-[0.9]">
              <div className="rounded-[18px] border border-black/[0.055] bg-white/[0.72] p-[18px] shadow-[0_18px_48px_-24px_rgba(15,23,42,0.28)]">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="flex h-5 w-5 items-center justify-center gap-[2px] rounded-[6px] bg-gradient-to-br from-[#0066ff] to-[#00c2ff]">
                      <span className="h-2 w-[3px] rounded-full bg-white/90" />
                      <span className="h-2 w-[3px] rounded-full bg-white/55" />
                    </div>
                    <div className="h-1.5 w-16 rounded-full bg-black/[0.14]" />
                  </div>
                  <div className="flex gap-2">
                    <div className="h-1.5 w-6 rounded-full bg-black/[0.09]" />
                    <div className="h-1.5 w-8 rounded-full bg-black/[0.09]" />
                  </div>
                </div>

                <div className="mt-5 flex items-start gap-3.5">
                  <div className="flex h-[54px] w-[43px] shrink-0 flex-col justify-between overflow-hidden rounded-[7px] bg-gradient-to-br from-[#0055ff] via-[#0088ff] to-[#00c2ff] p-2 shadow-sm">
                    <span className="h-1.5 w-6 rounded-full bg-white/85" />
                    <span className="space-y-1">
                      <span className="block h-1 w-7 rounded-full bg-white/55" />
                      <span className="block h-1 w-5 rounded-full bg-white/35" />
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="h-2.5 w-[88%] rounded-full bg-black/[0.22]" />
                    <div className="mt-2 h-1.5 w-[58%] rounded-full bg-black/[0.1]" />
                    <div className="mt-3 flex items-center gap-2">
                      <div className="h-1.5 w-20 rounded-full bg-[#0066ff]/30" />
                      <div className="h-1.5 w-10 rounded-full bg-black/[0.08]" />
                    </div>
                  </div>
                </div>

                <div className="mt-5 grid grid-cols-2 gap-2.5">
                  {[0, 1].map((card) => (
                    <div
                      key={card}
                      className="rounded-[11px] border border-black/[0.045] bg-white/70 p-2.5"
                    >
                      <div className="flex items-center justify-between">
                        <div className="h-1.5 w-10 rounded-full bg-black/[0.17]" />
                        <div className="h-1.5 w-6 rounded-full bg-[#34c759]/30" />
                      </div>
                      <div className="mt-2.5 h-1 w-[92%] rounded-full bg-black/[0.07]" />
                      <div className="mt-1.5 h-1 w-[70%] rounded-full bg-black/[0.07]" />
                      <div className="mt-2.5 flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full bg-[#ff9500]/40" />
                        <div className="h-1 w-7 rounded-full bg-black/[0.07]" />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="absolute bottom-[28px] left-[34px] w-[53%] max-w-[330px] rounded-[14px] border border-black/[0.04] bg-white/[0.45] p-3.5 opacity-50 blur-[5px]">
              <div className="h-1.5 w-24 rounded-full bg-black/[0.16]" />
              <div className="mt-3 space-y-2.5">
                {[0, 1, 2].map((line) => (
                  <div key={line} className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full border border-black/10" />
                    <div className="h-1.5 w-[72%] rounded-full bg-black/[0.08]" />
                    <div className="ml-auto h-1.5 w-8 rounded-full bg-[#34c759]/25" />
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="workbench-float">
            <Workbench />
          </div>
        </div>
      </div>
    </div>
  );
}
