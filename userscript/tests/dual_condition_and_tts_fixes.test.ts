// 双条件计分修复 + 自动重做 + 多轮挂满后提交 + 50% 过关线 + 本地 TTS 预设单测
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { AccuracyController } from '../src/core/accuracyControl';
import { DEFAULT_CONFIG, validateConfig } from '../src/core/config';
import { resetGmMemoryForTest } from '../src/core/gm';
import { PublishTaskScope } from '../src/browser/navigator';
import { AppRunner } from '../src/engine/runner';
import { buildStudyPlan, SessionStore } from '../src/engine/sessionStore';
import { PublishAnswerExecutor } from '../src/solvers/v3Executor';
import { TaskOrchestrator } from '../src/solvers/orchestrator';

function createWindow(
  html: string,
  url = 'https://ipub.unipus.cn/learner/course-v3/abc',
): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  return { win: dom.window as unknown as Window & typeof globalThis, doc: dom.window.document };
}

describe('dual-condition & TTS fixes', () => {
  it('supports force_redo_submitted config flag defaulting to false', () => {
    expect(DEFAULT_CONFIG.force_redo_submitted).toBe(false);
    expect(validateConfig({}).force_redo_submitted).toBe(false);
    expect(validateConfig({ force_redo_submitted: true }).force_redo_submitted).toBe(true);
    expect(validateConfig({ force_redo_submitted: 'yes' }).force_redo_submitted).toBe(true);
  });

  it('protects 50% submit floor in AccuracyController when target low is in [50, 60)', () => {
    const controller = new AccuracyController(50, 50, {
      next: () => 0,
      pick: (values) => values[0],
      sampleRange: (n, k) => Array.from({ length: Math.min(n, k) }, (_, i) => i),
    });
    for (const [total, maxWrong] of [
      [1, 0],
      [2, 1],
      [3, 1],
      [4, 2],
      [5, 2],
      [7, 3],
    ]) {
      const [wrong] = controller.planWrongIndices(total, { enforceSubmitFloor: true });
      expect(wrong.size).toBeLessThanOrEqual(maxWrong);
    }
  });

  it('detects 50% rejection messages in v3 executor', () => {
    const { win, doc } = createWindow(`
      <div class="ant-message-notice-content">本次作答未达到 50%，请重新作答</div>
    `);
    const executor = new PublishAnswerExecutor({ win, doc });
    expect(executor.findRejectionMessage(doc)).toContain('未达到 50%');
  });

  it('defers study + submit until the final round in multi-round plans', () => {
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['task-0'],
      totalMs: 30 * 60_000,
      submitAfterSegment: true,
      rng: () => 0.5,
    });
    expect(plan.segments).toHaveLength(3);
    expect(plan.segments[0].skipSubmit).toBe(true);
    expect(plan.segments[1].skipSubmit).toBe(true);
    expect(plan.segments[2].skipSubmit).toBeUndefined();

    const store = new SessionStore({ autoLoad: false });
    store.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1', plan);
    store.claimOwnership('tab-1');

    // 第 1、2 轮只挂时长，不触发 pending 提交
    store.setActiveTask('task-0');
    const r1 = store.recordStudyTime('task-0', 'tab-1', plan.segments[0].targetMs);
    expect(r1).toEqual({ segmentDone: true, planDone: false });
    expect(store.state.study?.segments[0].submitState).toBeUndefined();
    expect(store.state.study?.currentIndex).toBe(1);

    store.setActiveTask('task-0');
    const r2 = store.recordStudyTime('task-0', 'tab-1', plan.segments[1].targetMs);
    expect(r2).toEqual({ segmentDone: true, planDone: false });
    expect(store.state.study?.segments[1].submitState).toBeUndefined();
    expect(store.state.study?.currentIndex).toBe(2);

    // 第 3 轮（末轮）挂满后才进入待提交态
    store.setActiveTask('task-0');
    const r3 = store.recordStudyTime('task-0', 'tab-1', plan.segments[2].targetMs);
    expect(r3).toEqual({ segmentDone: true, planDone: false });
    expect(store.state.study?.segments[2].submitState).toBe('pending');
    expect(store.state.study?.currentIndex).toBe(2);
  });

  it('clicks 重新作答 on submitted v3 groups when force_redo_submitted is enabled', async () => {
    const { win, doc } = createWindow(`
      <div id="g1" data-ipublish-question-group-type="single_choice_group">
        <div data-question-id="q1" data-ipublish-question-type="single_choice">
          <div class="editor-content">1. Pick A</div>
          <div data-option-value="A" class="answer_option"><span class="option-label">A</span><div class="editor-content">Apple</div></div>
          <div data-option-value="B" class="answer_option"><span class="option-label">B</span><div class="editor-content">Banana</div></div>
        </div>
        <button id="submit-btn" data-ipublish-event-type="question-submit">重新作答</button>
      </div>
    `);
    let redoClicked = false;
    let submitClicked = false;
    const btn = doc.getElementById('submit-btn')!;
    btn.addEventListener('click', () => {
      if (btn.textContent === '重新作答') {
        redoClicked = true;
        btn.textContent = '提交';
      } else if (btn.textContent === '提交') {
        submitClicked = true;
        btn.textContent = '重新作答';
      }
    });
    for (const opt of doc.querySelectorAll('.answer_option')) {
      opt.addEventListener('click', () => {
        opt.setAttribute('aria-checked', 'true');
      });
    }

    let nowMs = 0;
    const orchestrator = new TaskOrchestrator({
      config: { ...DEFAULT_CONFIG, force_redo_submitted: true, answer_api_enabled: false },
      doc,
      win,
      aiClient: {
        enabled: true,
        ask: async () => '1. A',
      },
      now: () => nowMs,
      sleepFn: async (ms) => {
        nowMs += ms;
      },
    });
    const res = await orchestrator.solveV3InDocument({
      doc,
      win,
      scope: new PublishTaskScope(),
      autoSubmit: true,
    });
    expect(redoClicked).toBe(true);
    expect(submitClicked).toBe(true);
    expect(res.outcome).toBe('done');
  });

  it('validates rate_limit_auto_resume and rate_limit_wait_minutes config defaults and bounds', () => {
    expect(DEFAULT_CONFIG.rate_limit_auto_resume).toBe(false);
    expect(DEFAULT_CONFIG.rate_limit_wait_minutes).toBe(3);
    expect(validateConfig({}).rate_limit_auto_resume).toBe(false);
    expect(validateConfig({}).rate_limit_wait_minutes).toBe(3);
    expect(validateConfig({ rate_limit_auto_resume: true, rate_limit_wait_minutes: 5 })).toMatchObject({
      rate_limit_auto_resume: true,
      rate_limit_wait_minutes: 5,
    });
    expect(validateConfig({ rate_limit_wait_minutes: 0 }).rate_limit_wait_minutes).toBe(3);
    expect(validateConfig({ rate_limit_wait_minutes: 120 }).rate_limit_wait_minutes).toBe(60);
  });

  it('auto-resumes batch after configured wait minutes on 600001 rate limit and supports cancel via stop()', async () => {
    vi.useFakeTimers();
    try {
      const directoryUrl = 'https://ucloud.unipus.cn/app/cmgt/resource-detail/1';
      const makeSession = () => {
        resetGmMemoryForTest();
        const s = new SessionStore({ now: () => 1000 });
        s.setTasks([
          {
            id: 'task-0',
            l1_idx: 0,
            l2_idx: -1,
            l1_title: 'Passage 2-1',
            l2_title: '',
            display: 'Passage 2-1',
            is_l2: false,
            is_compulsory: true,
            section: 'Unit 2',
            status: 'todo',
          },
        ]);
        s.setSelection(['task-0'], true);
        s.startBatch(directoryUrl);
        s.setActiveTask('task-0', 0, '');
        s.save();
        return s;
      };

      // 1) 开启 3 分钟自动续跑：3 分钟前不跳转，满 3 分钟自动返回目录继续
      const session1 = makeSession();
      const { win: win1, doc: doc1 } = createWindow(
        '',
        'https://ucontent.unipus.cn/pc.html?courseResourceId=1#/course-v2:abc',
      );
      const navigate1 = vi.fn();
      let nowMs = 10_000;
      const runner1 = new AppRunner({
        win: win1,
        doc: doc1,
        session: session1,
        tabId: 'tab-rate-1',
        config: { ...DEFAULT_CONFIG, rate_limit_auto_resume: true, rate_limit_wait_minutes: 3 },
        navigate: navigate1,
        now: () => nowMs,
        heartbeatMs: 0,
        relayPollMs: 0,
        playerReadyDelayMs: 0,
        orchestratorFactory: () =>
          ({
            solveV2Task: async () => ({
              outcome: 'rate_limited',
              reason: '平台限制提交频率（600001）',
            }),
            solveV3InDocument: async () => ({ outcome: 'done' }),
            solvePublishQuizInDocument: async () => true,
          }) as never,
      });

      await runner1.onPageReady();
      expect(navigate1).not.toHaveBeenCalled();
      expect(runner1.snapshot().rateLimitRemainingMs).toBe(180_000);
      expect(
        runner1.snapshot().logs.some((entry) => entry.message.includes('3 分钟后自动继续')),
      ).toBe(true);

      nowMs += 179_000;
      await vi.advanceTimersByTimeAsync(179_000);
      expect(navigate1).not.toHaveBeenCalled();
      expect(runner1.snapshot().rateLimitRemainingMs).toBe(1_000);

      nowMs += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(navigate1).toHaveBeenCalledWith(directoryUrl);
      expect(runner1.snapshot().rateLimitRemainingMs).toBe(0);
      runner1.dispose();

      // 2) 冷却期间点击 stop() 立即取消自动续跑
      const session2 = makeSession();
      const { win: win2, doc: doc2 } = createWindow(
        '',
        'https://ucontent.unipus.cn/pc.html?courseResourceId=1#/course-v2:abc',
      );
      const navigate2 = vi.fn();
      const runner2 = new AppRunner({
        win: win2,
        doc: doc2,
        session: session2,
        tabId: 'tab-rate-2',
        config: { ...DEFAULT_CONFIG, rate_limit_auto_resume: true, rate_limit_wait_minutes: 3 },
        navigate: navigate2,
        now: () => nowMs,
        heartbeatMs: 0,
        relayPollMs: 0,
        playerReadyDelayMs: 0,
        orchestratorFactory: () =>
          ({
            solveV2Task: async () => ({
              outcome: 'rate_limited',
              reason: '平台限制提交频率（600001）',
            }),
            solveV3InDocument: async () => ({ outcome: 'done' }),
            solvePublishQuizInDocument: async () => true,
          }) as never,
      });

      await runner2.onPageReady();
      expect(runner2.snapshot().rateLimitRemainingMs).toBe(180_000);
      runner2.stop();
      expect(runner2.snapshot().rateLimitRemainingMs).toBe(0);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(navigate2).not.toHaveBeenCalled();
      runner2.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
