// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  describeDirectoryPageState,
  enrichTaskGrading,
  formatTaskDisplay,
  isActiveUnit,
  isPlaceholderUnitLabel,
  parseUnitLabel,
  readUnitTabState,
  readVisibleTasks,
  resolveUnitDisplay,
  scanCourseDirectory,
  scanLegacyTabs,
  scanTasks,
  selectCourseUnit,
  statusKey,
  TASK_ITEM_SELECTOR,
  type CatalogLogger,
} from '../src/browser/courseCatalog';
import {
  findNextPageButton,
  findVisibleSubmitButton,
  generateContentHash,
  generateQuestionsSignature,
  handleConfirmDialog,
  isSubmitButton,
  openCatalogTask,
  PublishTaskScope,
  waitForSubmitComplete,
} from '../src/browser/navigator';
import { isPublishPage, classifyPage, findPublishIframe, playerDirectoryTarget } from '../src/browser/playerDetect';
import {
  SessionStore,
  SESSION_STORAGE_KEY,
  buildStudyPlan,
  studyBoundary,
  studyCurrentSegment,
  studyHasPendingSubmit,
  studyRemainingSegmentMs,
  STUDY_CURRENT_TASK_ID,
} from '../src/engine/sessionStore';
import { gmSetValue, resetGmMemoryForTest } from '../src/core/gm';
import {
  assignTaskStudyDates,
  fetchUnitStudyWindows,
  isOutOfStudyWindow,
  selectableTask,
} from '../src/core/taskGrading';
import type { CatalogTask, Question } from '../src/types/models';
import { QuestionType } from '../src/types/models';

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //

interface TestWindow {
  win: Window & typeof globalThis;
  doc: Document;
}

function createWindow(html = '<!doctype html><html><body></body></html>', url = 'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824'): TestWindow {
  const dom = new JSDOM(html, { url });
  const win = dom.window as unknown as Window & typeof globalThis;
  return { win, doc: win.document };
}

function makeClock(start = 0): {
  nowFn: () => number;
  sleepFn: (ms: number) => Promise<void>;
  advance: (ms: number) => void;
  current: () => number;
} {
  let value = start;
  return {
    nowFn: () => value,
    sleepFn: async (ms: number) => {
      value += ms;
    },
    advance: (ms: number) => {
      value += ms;
    },
    current: () => value,
  };
}

function makeTask(partial: Partial<CatalogTask> = {}): CatalogTask {
  return {
    l1_idx: 0,
    l2_idx: -1,
    l1_title: 'Task',
    l2_title: '',
    display: 'Task',
    is_l2: false,
    is_compulsory: true,
    section: '',
    status: 'todo',
    ...partial,
  };
}

function makeLogger(): { messages: string[]; logger: CatalogLogger } {
  const messages: string[] = [];
  return {
    messages,
    logger: (message: string) => {
      messages.push(message);
    },
  };
}

// --------------------------------------------------------------------------- //
// course catalog
// --------------------------------------------------------------------------- //

describe('courseCatalog', () => {
  it('reads visible tasks with section path, status and compulsory flag', () => {
    const { doc } = createWindow(`
      <div class="ant-collapse">
        <div class="ant-collapse-header">必修 Reading</div>
        <div class="ant-collapse-content">
          <div class="taskItemInnerLayout">
            <span class="taskTypeName">Task One</span>
            <span class="taskPassStateTip">已完成</span>
            <span class="taskRequireIcon"></span>
          </div>
          <div class="taskItemInnerLayout" style="display:none">
            <span class="taskTypeName">Hidden Task</span>
          </div>
        </div>
      </div>
    `);
    const tasks = readVisibleTasks(doc);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      name: 'Task One',
      status: '已完成',
      compulsory: true,
      section: 'Reading',
    });
    expect(tasks[0].element).toBeInstanceOf(Object);
  });

  it('describes directory page state', () => {
    const { doc, win } = createWindow(
      `<div class="unitTabScrollContainer"><div>Unit 1</div><div>Unit 2</div></div>
       <div class="taskItemInnerLayout"><span class="taskTypeName">A</span></div>
       <div class="ant-spin-spinning"></div>`,
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    const state = describeDirectoryPageState(doc, win);
    expect(state.url).toContain('resource-detail/1');
    expect(state.unit_count).toBe(2);
    expect(state.task_count).toBe(1);
    expect(state.spinning).toBe(true);
  });

  it('normalizes all 15 status boundaries', () => {
    const doing = [
      '进行中',
      '未达标',
      'In Progress',
      'Not Completed',
      'not yet finished',
      'not passed',
    ];
    const todo = ['未开始', 'Not Started', 'not yet done'];
    const done = ['已完成', '已通过', 'Completed', 'Done'];
    for (const text of doing) expect(statusKey(text), text).toBe('doing');
    for (const text of todo) expect(statusKey(text), text).toBe('todo');
    for (const text of done) expect(statusKey(text), text).toBe('done');
    expect(statusKey('已锁定')).toBe('unknown');
    expect(statusKey('')).toBe('unknown');
  });

  it('parses unit labels and placeholders', () => {
    expect(parseUnitLabel('Unit 3')).toEqual(['Unit 3', false]);
    expect(parseUnitLabel('unit12')).toEqual(['Unit 12', false]);
    expect(parseUnitLabel('Starter')).toEqual(['预备单元 · Starter', true]);
    expect(parseUnitLabel('')).toEqual(['预备单元 · ', true]);
    expect(parseUnitLabel('123')).toEqual(['123', false]);
    expect(isPlaceholderUnitLabel('  -- ')).toBe(true);
    expect(isPlaceholderUnitLabel('Unit 1')).toBe(false);
  });

  it('resolves duplicate/placeholder unit labels from the panel', () => {
    const { doc } = createWindow('<div class="unitTitle">Unit 5</div>');
    const info = { label: '', display: '预备单元 · ', is_preview: true };
    expect(resolveUnitDisplay(info, false, doc)).toEqual(['Unit 5', false]);
    const normal = { label: 'Unit 2', display: 'Unit 2', is_preview: false };
    expect(resolveUnitDisplay(normal, false, doc)).toEqual(['Unit 2', false]);
  });

  it('formats task display and dedupes sections', () => {
    expect(
      formatTaskDisplay(true, 'Unit 1', 'Reading', 'Task A', '已完成'),
    ).toBe('[必修] · Unit 1 · Reading · Task A · 已完成');
    expect(formatTaskDisplay(false, 'Unit 1', 'Task A', 'Task A', '')).toBe(
      '[选修] · Unit 1 · Task A',
    );
    expect(formatTaskDisplay(true, 'Unit 1', 'B / A / B', 'Task A', '')).toBe(
      '[必修] · Unit 1 · B / A · Task A',
    );
  });

  it('detects active unit tabs', () => {
    const { doc } = createWindow(`
      <div id="a" aria-selected="true"></div>
      <div id="b" aria-selected="false" class="tabactive"></div>
      <div id="c" class="tab active"></div>
    `);
    expect(isActiveUnit(doc.getElementById('a'))).toBe(true);
    expect(isActiveUnit(doc.getElementById('b'))).toBe(false);
    expect(isActiveUnit(doc.getElementById('c'))).toBe(true);
    expect(isActiveUnit(null)).toBe(false);
  });

  it('ports playerDirectoryTarget (normal / callback / rejections)', () => {
    expect(
      playerDirectoryTarget(
        'https://ucontent.unipus.cn/_explorationpc_default/pc.html?courseResourceId=20000980824#/course-v2:abc/courseware/unit1/task9',
      ),
    ).toEqual(['20000980824', 'unit1']);
    const callback = encodeURIComponent(
      'https://ucontent.unipus.cn/pc.html?courseResourceId=12345',
    );
    expect(
      playerDirectoryTarget(
        `https://ucontent.unipus.cn/pc.html?sourceCallBackUrl=${callback}#/course-v2:a/courseware/u2/t1`,
      ),
    ).toEqual(['12345', 'u2']);
    expect(
      playerDirectoryTarget('https://ucontent.unipus.cn/pc.html?courseResourceId=abc#/courseware/u1'),
    ).toEqual(['', '']);
    expect(
      playerDirectoryTarget('https://example.com/pc.html?courseResourceId=123#/courseware/u1'),
    ).toEqual(['', '']);
  });

  it('classifies pages and detects publish frames', () => {
    expect(classifyPage('https://uai.unipus.cn/sso/index.html?service=x')).toBe('sso');
    expect(classifyPage('https://sso.unipus.cn/sso/login?service=x')).toBe('sso');
    expect(classifyPage('https://ucontent.unipus.cn/cas-auth/login?next=x')).toBe('sso');
    expect(classifyPage('https://ucloud.unipus.cn/home')).toBe('ucloud_home');
    expect(classifyPage('https://unipus.cn/sso/login?service=x')).toBe('sso');
    // 隐藏登录表单不能盖过目录 DOM 铁证（同域族与旧版 menuBox 都一样）
    expect(
      classifyPage(
        'https://ucloud.unipus.cn/app/cmgt/resource-detail/123',
        createWindow(
          '<div class="unitTabScrollContainer"></div><form><input id="username"><input id="password"></form>',
        ).doc,
      ),
    ).toBe('ucloud_directory');
    expect(
      classifyPage(
        'https://uai.unipus.cn/course/123',
        createWindow(
          '<div class="taskItemInnerLayout"></div><input id="username"><input id="password">',
        ).doc,
      ),
    ).toBe('ucloud_directory');
    expect(
      classifyPage(
        'https://u.unipus.cn/user/student/mycourse/courseCatalog',
        createWindow(
          '<div id="menuBox" class="student-menu-ucontent"></div><input id="username"><input id="password">',
        ).doc,
      ),
    ).toBe('ucloud_directory');
    // 其他 *.unipus.cn 页面：只要真实渲染登录表单仍算登录页
    expect(
      classifyPage(
        'https://other.unipus.cn/whatever',
        createWindow('<form><input id="username"><input id="password"></form>').doc,
      ),
    ).toBe('sso');
    expect(
      classifyPage('https://ucloud.unipus.cn/app/cmgt/resource-detail/123'),
    ).toBe('ucloud_directory');
    // P0-1：非纯数字 id / course-detail / 带额外路径段都必须识别为目录页
    expect(
      classifyPage('https://ucloud.unipus.cn/app/cmgt/course-detail/12345'),
    ).toBe('ucloud_directory');
    expect(
      classifyPage('https://ucloud.unipus.cn/app/cmgt/resource-detail/12345/extra?tab=1'),
    ).toBe('ucloud_directory');
    expect(
      classifyPage('https://ucloud.unipus.cn/app/cmgt/resource-detail/abc-def'),
    ).toBe('ucloud_directory');
    expect(
      classifyPage('https://ucontent.unipus.cn/a/publishpc_default/pc.html'),
    ).toBe('player_v3_shell');
    // P1-7：任意 *.unipus.cn 外壳都按 v3 外壳处理
    expect(
      classifyPage('https://ipublish.unipus.cn/book/1/publishpc_default/pc.html'),
    ).toBe('player_v3_shell');
    expect(
      classifyPage(
        'https://ucontent.unipus.cn/_pc_default/pc.html#/course-v2:abc/courseware/u1',
      ),
    ).toBe('player_v2');
    expect(classifyPage('https://ipub.unipus.cn/learner/index.html')).toBe(
      'player_v3_frame',
    );
    expect(
      classifyPage('https://ipub.unipus.cn/learner/testing/quiz.html'),
    ).toBe('player_v3_quiz_frame');

    const { doc } = createWindow(
      '<iframe id="ipublish-pc-book-easy-iframe" src="https://ipub.unipus.cn/x"></iframe>',
    );
    expect(findPublishIframe(doc)?.id).toBe('ipublish-pc-book-easy-iframe');
    expect(
      isPublishPage(
        'https://ucontent.unipus.cn/a/publishpc_default/pc.html',
        doc,
      ),
    ).toBe(true);
    expect(
      isPublishPage('https://ucontent.unipus.cn/pc.html', doc),
    ).toBe(false);
  });

  it('selects units with signature change / stable signature / timeout / stop', async () => {
    const build = () => {
      const { win, doc } = createWindow(`
        <div class="unitTabScrollContainer">
          <div id="id-u1-tab" class="tab" aria-selected="false">Unit 1</div>
          <div id="id-u2-tab" class="tab" aria-selected="false">Unit 2</div>
        </div>
        <div class="taskItemInnerLayout"><span class="taskTypeName">Task A</span><span class="taskPassStateTip">已完成</span></div>
      `);
      const tab = doc.getElementById('id-u1-tab') as HTMLElement;
      return { win, doc, tab };
    };

    // 1) 签名变化立即成功
    {
      const { win, doc, tab } = build();
      const clicks = vi.fn();
      tab.addEventListener('click', () => {
        clicks();
        tab.setAttribute('aria-selected', 'true');
        const name = doc.querySelector('.taskTypeName');
        if (name) name.textContent = 'Task Changed';
      });
      const clock = makeClock();
      await expect(
        selectCourseUnit(tab, {
          doc,
          win,
          nowFn: clock.nowFn,
          sleepFn: clock.sleepFn,
        }),
      ).resolves.toBeUndefined();
      expect(clicks).toHaveBeenCalledTimes(1);
    }

    // 2) 同签名稳定 2.5s 成功
    {
      const { win, doc, tab } = build();
      tab.addEventListener('click', () => tab.setAttribute('aria-selected', 'true'));
      const times = [0, 1000, 2000, 3000];
      let index = 0;
      const nowFn = () => times[Math.min(index++, times.length - 1)];
      const sleepFn = vi.fn(async () => {});
      await expect(
        selectCourseUnit(tab, {
          doc,
          win,
          nowFn,
          sleepFn,
          stableSameSignatureMs: 2500,
          timeoutMs: 12000,
        }),
      ).resolves.toBeUndefined();
      expect(sleepFn.mock.calls.length).toBeGreaterThanOrEqual(3);
    }

    // 3) 始终未激活 → 超时且不误判成功
    {
      const { win, doc, tab } = build();
      const clock = makeClock();
      let time = 0;
      const nowFn = () => (time += 1000);
      await expect(
        selectCourseUnit(tab, {
          doc,
          win,
          nowFn,
          sleepFn: clock.sleepFn,
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/切换Unit超时/);
    }

    // 4) stop 已置位 → 立即中止且一次都不点击
    {
      const { win, doc, tab } = build();
      const clicks = vi.fn();
      tab.addEventListener('click', clicks);
      const controller = new AbortController();
      controller.abort();
      await expect(
        selectCourseUnit(tab, {
          doc,
          win,
          signal: controller.signal,
          sleepFn: async () => {},
        }),
      ).rejects.toThrow(/单元切换已停止/);
      expect(clicks).not.toHaveBeenCalled();
    }

    // 5) 激活但未就绪 → 超时
    {
      const { win, doc } = createWindow(`
        <div class="unitTabScrollContainer">
          <div id="id-u1-tab" class="tab" aria-selected="false">Unit 1</div>
        </div>
      `);
      const tab = doc.getElementById('id-u1-tab') as HTMLElement;
      tab.addEventListener('click', () => tab.setAttribute('aria-selected', 'true'));
      let time = 0;
      await expect(
        selectCourseUnit(tab, {
          doc,
          win,
          nowFn: () => (time += 1000),
          sleepFn: async () => {},
          timeoutMs: 2000,
        }),
      ).rejects.toThrow(/切换Unit超时/);
    }
  });

  it('selectCourseUnit ignores hidden cached-unit task nodes when checking allGone', async () => {
    // 从播放器返回 / 切单元后，文档里常残留上一单元的隐藏缓存节点（`display:none`）。
    // 它们既不算「旧任务」，也不能让 `every(!visible)` 直接短路成切换成功。
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer">
        <div id="id-u1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
        <div id="id-u2-tab" class="tab" aria-selected="false"><span class="unitName">Unit 2</span></div>
      </div>
      <div class="unitTitle">Unit 2</div>
      <div class="taskItemInnerLayout" id="u1-task"><span class="taskTypeName">Unit 1 task</span><span class="taskPassStateTip">已完成</span></div>
      <div class="taskItemInnerLayout" id="u2-cached" style="display:none"><span class="taskTypeName">Cached unit 2 task</span><span class="taskPassStateTip">未开始</span></div>
    `);
    const tab = doc.getElementById('id-u2-tab') as HTMLElement;
    tab.addEventListener('click', () => {
      tab.setAttribute('aria-selected', 'true');
      doc.getElementById('id-u1-tab')!.setAttribute('aria-selected', 'false');
      // 旧单元可见任务被新节点替换（签名不变），缓存节点继续隐藏
      const previous = doc.getElementById('u1-task')!;
      const fresh = previous.cloneNode(true) as Element;
      fresh.id = 'u2-task';
      previous.replaceWith(fresh);
    });
    const clock = makeClock();
    await expect(
      selectCourseUnit(tab, {
        doc,
        win,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      }),
    ).resolves.toBeUndefined();
    // 隐藏缓存节点不会被当成可见任务
    expect(readUnitTabState(tab, doc).taskCount).toBe(1);
    expect(readUnitTabState(tab, doc).active).toBe(true);
    const cached = doc.getElementById('u2-cached') as HTMLElement;
    expect(cached.isConnected).toBe(true);
    expect(cached.style.display).toBe('none');
  });

  it('waits for the delayed task DOM swap after a unit switch instead of skipping', async () => {
    // 切单元后任务面板先在旧内容上停留一段时间才渲染目标任务；
    // `openCatalogTask` 不能在这段窗口里直接返回 skipped。
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer">
        <div id="id-u1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
      </div>
      <div class="unitTitle">Unit 1</div>
      <div class="taskItemInnerLayout"><span class="taskTypeName">Warm-up</span><span class="taskPassStateTip">已完成</span></div>
    `);
    const clicked: string[] = [];
    setTimeout(() => {
      doc.body.insertAdjacentHTML(
        'beforeend',
        '<div class="taskItemInnerLayout" id="late-task"><span class="taskTypeName">Quiz</span><span class="taskPassStateTip">未开始</span></div>',
      );
      doc.querySelector('#late-task .taskTypeName')!.addEventListener('click', () => {
        clicked.push('Quiz');
      });
    }, 120);
    const task = makeTask({ l1_title: 'Quiz', section: '', _unit_id: 'u1' });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        verifyOpenMs: 0,
        waitForTasksMs: 3000,
        sleepFn: (ms) =>
          new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      }),
    ).resolves.toBe('opened');
    expect(clicked).toEqual(['Quiz']);
  });

  it('scans the course directory and enriches grading records', async () => {
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer">
        <div id="id-unit-1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
      </div>
      <div class="unitTitle">Unit 1</div>
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Reading Task</span>
        <span class="taskPassStateTip">已完成</span>
        <span class="taskRequireIcon"></span>
      </div>
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Writing Task</span>
        <span class="taskPassStateTip">未开始</span>
      </div>
    `);
    const { logger, messages } = makeLogger();
    const fetchGradingFn = vi.fn(async () => ({
      units: [
        {
          unit_id: 'unit-1',
          tree: [
            {
              nodeId: 'unit-1',
              role: 'unit',
              name: 'Unit 1',
              children: [
                {
                  role: 'task',
                  name: 'Reading Task',
                  scoreTaskFlag: true,
                  score: 85.5,
                  finishProgress: 100,
                },
                {
                  role: 'task',
                  name: 'Writing Task',
                  scoreTaskFlag: false,
                  score: 0,
                  finishProgress: 0,
                },
              ],
            },
          ],
        },
      ],
      failed: 0,
    }));

    const tasks = await scanCourseDirectory({
      doc,
      win,
      logger,
      fetchGradingFn,
    });

    expect(fetchGradingFn).toHaveBeenCalledWith(
      '20000980824',
      ['unit-1'],
      expect.any(Object),
    );
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({
      l1_title: 'Reading Task',
      unit_label: 'Unit 1',
      _unit_id: 'unit-1',
      _unit_idx: 0,
      _name_occurrence: 0,
      status: 'done',
      is_compulsory: true,
      is_scored: true,
      score: 85.5,
      progress: 100,
    });
    expect(tasks[0].display).toBe(
      '[必修] · Unit 1 · Reading Task · 已完成 · 计分 · 已有 85.5 分',
    );
    expect(tasks[1]).toMatchObject({
      l1_title: 'Writing Task',
      status: 'todo',
      is_compulsory: false,
      is_scored: false,
      score: 0,
    });
    expect(tasks[1].display).toBe(
      '[选修] · Unit 1 · Writing Task · 未开始 · 不计分 · 已有 0 分',
    );
    expect(messages.some((message) => message.includes('课程目录页，找到 1 个 Unit'))).toBe(true);
    expect(messages.some((message) => message.includes('计分标记：计分 1，不计分 1，未知 0'))).toBe(true);
  });

  it('enrichTaskGrading fixes placeholder unit names from the API', async () => {
    const { win, doc } = createWindow();
    const tasks = [
      makeTask({
        l1_title: 'Task B',
        unit_label: '预备单元 · ',
        unit_is_preview: true,
        _unit_id: 'u2',
        status: 'todo',
        status_text: '未开始',
      }),
    ];
    await enrichTaskGrading(tasks, {
      doc,
      win,
      fetchGradingFn: async () => ({
        units: [
          {
            unit_id: 'u2',
            tree: [{ nodeId: 'u2', role: 'unit', name: 'Unit 12', children: [] }],
          },
        ],
        failed: 0,
      }),
    });
    expect(tasks[0].unit_label).toBe('Unit 12');
    expect(tasks[0].unit_is_preview).toBe(false);
    expect(tasks[0].display).toContain('[必修] · Unit 12 · Task B · 未开始');
    expect(tasks[0].display).toContain('计分未知');
  });

  it('treats uai.unipus.cn as a directory host unless it is really a login page', () => {
    // 登录页：`/sso` 路径
    expect(classifyPage('https://uai.unipus.cn/sso/index.html?service=x')).toBe('sso');
    expect(classifyPage('https://uai.unipus.cn/login')).toBe('sso');
    // 目录路由
    expect(
      classifyPage('https://uai.unipus.cn/app/cmgt/resource-detail/20000980824'),
    ).toBe('ucloud_directory');
    // DOM 已有目录容器：即使挂在 `/home` 也绝不误判为登录页
    const { doc } = createWindow(
      '<!doctype html><html><body><div class="unitTabScrollContainer"></div></body></html>',
      'https://uai.unipus.cn/home',
    );
    expect(classifyPage('https://uai.unipus.cn/home', doc)).toBe('ucloud_directory');
    // 真实登录表单才判 sso（#username + #password）
    const { doc: loginDoc } = createWindow(
      '<!doctype html><html><body><input id="username"><input id="password"></body></html>',
      'https://uai.unipus.cn/home',
    );
    expect(classifyPage('https://uai.unipus.cn/home', loginDoc)).toBe('sso');
    // 登录态首页
    expect(classifyPage('https://uai.unipus.cn/home')).toBe('ucloud_home');
  });

  it('detects a directory page by DOM containers even on an unknown route', () => {
    const { doc } = createWindow(
      '<!doctype html><html><body><div class="unitTabScrollContainer"></div></body></html>',
      'https://ucloud.unipus.cn/home',
    );
    expect(classifyPage('https://ucloud.unipus.cn/home', doc)).toBe('ucloud_directory');
    expect(isPublishPage('https://ucloud.unipus.cn/home', doc)).toBe(false);

    const { doc: taskDoc } = createWindow(
      '<!doctype html><html><body><div class="taskItemInnerLayout"></div></body></html>',
      'https://ucloud.unipus.cn/home?from=login',
    );
    expect(classifyPage(undefined, taskDoc)).toBe('ucloud_directory');
  });

  it('falls back to legacy chapter tabs', async () => {
    const { win, doc } = createWindow(`
      <div class="pc-header-tabs-container">
        <div class="pc-tab-row">
          <div class="tab">Chapter One</div>
        </div>
      </div>
    `);
    expect(await scanLegacyTabs(doc, { sleepFn: async () => undefined })).toHaveLength(1);
    const { logger } = makeLogger();
    const tasks = await scanTasks({
      doc,
      win,
      logger,
      waitForUnitsMs: 0,
      sleepFn: async () => undefined,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0].display).toBe('Chapter One');
  });

  it('clicks every level-1 tab before reading its level-2 tasks', async () => {
    const { win, doc } = createWindow(`
      <div class="pc-header-tabs-container">
        <div class="pc-tab-row">
          <div class="tab" id="tab-1" title="Chapter One">Chapter One</div>
          <div class="tab" id="tab-2" title="Chapter Two">Chapter Two</div>
        </div>
      </div>
      <div class="pc-header-tasks-container" id="tasks"></div>
    `);
    const tasksHost = doc.getElementById('tasks')!;
    const render = (label: string): void => {
      tasksHost.innerHTML = '';
      const row = doc.createElement('div');
      row.className = 'pc-header-tasks-row';
      for (const suffix of ['A', 'B']) {
        const task = doc.createElement('div');
        task.className = 'pc-task';
        task.textContent = `${label} Task ${suffix}`;
        row.appendChild(task);
      }
      tasksHost.appendChild(row);
    };
    render('One');
    const clicks: string[] = [];
    for (const id of ['tab-1', 'tab-2']) {
      const tab = doc.getElementById(id)!;
      tab.addEventListener('click', () => {
        clicks.push(id);
        render(id === 'tab-1' ? 'One' : 'Two');
      });
    }
    const tasks = await scanLegacyTabs(doc, {
      win,
      sleepFn: async () => undefined,
    });
    expect(clicks).toEqual(['tab-1', 'tab-2']);
    expect(tasks.map((task) => task.l1_title)).toEqual([
      'Chapter One',
      'Chapter One',
      'Chapter Two',
      'Chapter Two',
    ]);
    expect(tasks.map((task) => task.l2_title)).toEqual([
      'One Task A',
      'One Task B',
      'Two Task A',
      'Two Task B',
    ]);
  });

  it('returns immediately after navigating a player page back to the directory', async () => {
    const { win, doc } = createWindow(
      '<!doctype html><html><body></body></html>',
      'https://ucontent.unipus.cn/pc.html?courseResourceId=555#/course-v2:abc/courseware/u1',
    );
    const visited: string[] = [];
    const tasks = await scanCourseDirectory({
      doc,
      win,
      navigate: (url) => {
        visited.push(url);
      },
      waitForUnitsMs: 5000,
    });
    expect(tasks).toEqual([]);
    expect(visited).toEqual(['https://ucloud.unipus.cn/app/cmgt/resource-detail/555']);
  });

  it('reads unit tab state (active / ready / pending status)', () => {
    const { doc } = createWindow(`
      <div id="tab" class="tab" aria-selected="true" aria-controls="panel">Unit 1</div>
      <div id="panel">
        <div class="taskItemInnerLayout"><span class="taskTypeName">A</span><span class="taskPassStateTip">已锁定</span></div>
      </div>
    `);
    const state = readUnitTabState(doc.getElementById('tab'), doc);
    expect(state.active).toBe(true);
    expect(state.linked).toBe(true);
    expect(state.ready).toBe(true);
    expect(state.pendingStatus).toBe(true);
    expect(state.taskCount).toBe(1);
    expect(state.signature.length).toBeGreaterThan(0);
  });
});

// --------------------------------------------------------------------------- //
// navigator: submit safety
// --------------------------------------------------------------------------- //

describe('navigator submit safety', () => {
  it('classifies submit buttons (whitelist + blacklist)', () => {
    const { doc } = createWindow(`
      <button id="submit">提交</button>
      <button id="submit2" aria-label="Submit"></button>
      <button id="typed" type="submit">Go</button>
      <button id="done">已提交</button>
      <button id="done2">提交成功</button>
      <button id="next">下一题</button>
      <button id="cancel">取消</button>
      <button id="finish">完成</button>
    `);
    expect(isSubmitButton(doc.getElementById('submit'))).toBe(true);
    expect(isSubmitButton(doc.getElementById('submit2'))).toBe(true);
    expect(isSubmitButton(doc.getElementById('typed'))).toBe(true);
    expect(isSubmitButton(doc.getElementById('done'))).toBe(false);
    expect(isSubmitButton(doc.getElementById('done2'))).toBe(false);
    expect(isSubmitButton(doc.getElementById('next'))).toBe(false);
    expect(isSubmitButton(doc.getElementById('cancel'))).toBe(false);
    expect(isSubmitButton(doc.getElementById('finish'))).toBe(true);
    expect(isSubmitButton(null)).toBe(false);
  });

  it('finds the first visible submit button', () => {
    const { doc } = createWindow(`
      <button class="submit-btn" style="display:none">提交</button>
      <button class="submit-btn">提交</button>
    `);
    expect(findVisibleSubmitButton(doc)).toBe(doc.querySelectorAll('.submit-btn')[1]);
  });

  it('handles validation_error / info_overlay / confirm dialogs', () => {
    const validation = createWindow(`
      <div role="dialog">
        <div>还有3道题没有作答</div>
        <button>我知道了</button>
      </div>
    `);
    const validationClicks = vi.fn();
    validation.doc.querySelector('button')?.addEventListener('click', validationClicks);
    expect(handleConfirmDialog(validation.doc)).toBe('validation_error');
    expect(validationClicks).toHaveBeenCalledTimes(1);

    const overlay = createWindow(`
      <div class="ant-modal">
        <div>本单元学习时间不足</div>
        <button class="system-info-cloud-ok-button">知道了</button>
      </div>
    `);
    expect(handleConfirmDialog(overlay.doc)).toBe('info_overlay');

    const confirm = createWindow(`
      <div role="dialog">
        <div>确认提交本次作业？</div>
        <button>取消</button>
        <button>提交</button>
      </div>
    `);
    const clicks: string[] = [];
    for (const button of confirm.doc.querySelectorAll('button')) {
      button.addEventListener('click', () => clicks.push(button.textContent ?? ''));
    }
    expect(handleConfirmDialog(confirm.doc)).toBe('confirm');
    expect(clicks).toEqual(['提交']);

    const empty = createWindow('<div></div>');
    expect(handleConfirmDialog(empty.doc)).toBe('none');

    // Material-UI v0 弹窗：外层卡片无 class，仅 header 带 dialog-header-pc--dialog-header-*
    const muiConfirm = createWindow(`
      <div>
        <div class="dialog-header-pc--dialog-header-2qsXD"><i></i></div>
        <div>小U只记录你第一次答题的得分<br>确认要提交吗？</div>
        <div><button>确认</button><button>取消</button></div>
      </div>
    `);
    const muiClicks: string[] = [];
    for (const button of muiConfirm.doc.querySelectorAll('button')) {
      button.addEventListener('click', () => muiClicks.push(button.textContent ?? ''));
    }
    expect(handleConfirmDialog(muiConfirm.doc)).toBe('confirm');
    expect(muiClicks).toEqual(['确认']);
  });

  it('waitForSubmitComplete accepts success text and missing buttons', async () => {
    const success = createWindow('<button class="submit-btn">提交</button><div>提交成功</div>');
    const clock = makeClock();
    await expect(
      waitForSubmitComplete({
        doc: success.doc,
        win: success.win,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        timeoutMs: 5000,
      }),
    ).resolves.toBe(true);

    const gone = createWindow('<div>没有按钮</div>');
    const second = makeClock();
    await expect(
      waitForSubmitComplete({
        doc: gone.doc,
        win: gone.win,
        nowFn: second.nowFn,
        sleepFn: second.sleepFn,
        timeoutMs: 3000,
      }),
    ).resolves.toBe(true);
  });

  it('never treats 未提交成功 / Not submitted as success', async () => {
    for (const bodyText of [
      'Unsuccessful. Not submitted.',
      '未提交成功，请重试',
      '未保存成功',
    ]) {
      const { win, doc } = createWindow(`<button class="submit-btn">提交</button><div>${bodyText}</div>`);
      const clock = makeClock();
      await expect(
        waitForSubmitComplete({
          doc,
          win,
          nowFn: clock.nowFn,
          sleepFn: clock.sleepFn,
          timeoutMs: 3000,
          gradingTimeoutMs: 3000,
        }),
      ).resolves.toBe(false);
    }
  });

  it.each(['600001', '600002'])('rejects business failure %s after the submit button disappears', async (code) => {
    const { win, doc } = createWindow('<div>共0道题</div><button>返回修改</button>');
    (win as unknown as { __unipusSubmitMonitor: object }).__unipusSubmitMonitor = {
      reqCount: 2, inFlight: 0, gradingPending: false, submitSucceeded: false,
      lastError: `提交失败（${code}）：操作过于频繁`, reset() {},
    };
    const clock = makeClock();
    const logger = vi.fn();
    expect(await waitForSubmitComplete({ doc, win, logger,
      nowFn: clock.nowFn, sleepFn: clock.sleepFn })).toBe(false);
    expect(logger.mock.calls.flat().join(' ')).toContain(code);
  });

  it('requires the final submit result when only grading has finished', async () => {
    const { win, doc } = createWindow('<div>智能评测得分100</div>');
    (win as unknown as { __unipusSubmitMonitor: object }).__unipusSubmitMonitor = {
      reqCount: 1, inFlight: 0, gradingPending: false, submitSucceeded: false,
      lastError: '', reset() {},
    };
    const clock = makeClock();
    expect(await waitForSubmitComplete({ doc, win, timeoutMs: 1000,
      nowFn: clock.nowFn, sleepFn: clock.sleepFn })).toBe(false);
  });

  it('does not accept an empty answer summary as submit confirmation', async () => {
    const { win, doc } = createWindow('<div>共0道题</div><button>返回修改</button>');
    const clock = makeClock();
    expect(await waitForSubmitComplete({ doc, win,
      nowFn: clock.nowFn, sleepFn: clock.sleepFn })).toBe(false);
  });

  it('waits for the refreshed summary after network success', async () => {
    const { win, doc } = createWindow('<button class="submit-btn">提交</button><div>提交平均分：100</div>');
    (win as unknown as { __unipusSubmitMonitor: object }).__unipusSubmitMonitor = {
      reqCount: 1, inFlight: 0, gradingPending: false, submitSucceeded: true,
      lastError: '', reset() {},
    };
    const clock = makeClock();
    let sleeps = 0;
    expect(await waitForSubmitComplete({ doc, win,
      nowFn: clock.nowFn, sleepFn: async (ms) => {
        await clock.sleepFn(ms);
        if (++sleeps === 2) doc.body.innerHTML = '<div>答题小结</div><div>提交平均分：50</div>';
      } })).toBe(true);
    expect(doc.body.textContent).toContain('提交平均分：50');
  });

  it('accepts explicit success toast even when submit monitor observed non-zero/non-code JSON', async () => {
    const { win, doc } = createWindow('<div>提交成功！</div>');
    (win as unknown as { __unipusSubmitMonitor: object }).__unipusSubmitMonitor = {
      reqCount: 1, inFlight: 0, gradingPending: false, submitSucceeded: false,
      lastError: '', reset() {},
    };
    const clock = makeClock();
    await expect(
      waitForSubmitComplete({ doc, win, nowFn: clock.nowFn, sleepFn: clock.sleepFn }),
    ).resolves.toBe(true);
  });

  it('extends the timeout while iCorrect grading is pending without resubmitting', async () => {
    const { win, doc } = createWindow('<button class="submit-btn">提交</button><div>iCorrect 智能评测中</div>');
    const monitor = {
      reqCount: 1,
      inFlight: 1,
      gradingPending: true,
      submitSucceeded: false,
      lastError: '',
      reset() {},
    };
    (win as unknown as { __unipusSubmitMonitor: typeof monitor }).__unipusSubmitMonitor =
      monitor;
    const clock = makeClock();
    const submitFn = vi.fn(async () => true);
    const sleepFn = vi.fn(clock.sleepFn);
    const result = await waitForSubmitComplete({
      doc,
      win,
      nowFn: clock.nowFn,
      sleepFn,
      submitFn,
      timeoutMs: 1000,
      gradingTimeoutMs: 5000,
      pollMs: 500,
    });
    expect(result).toBe(false);
    expect(submitFn).not.toHaveBeenCalled();
    // 1.5s 初始等待 + 至少 5 轮 0.5s 轮询 → 说明超时被延长到 5s
    expect(sleepFn.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it('returns false immediately on validation_error', async () => {
    const { win, doc } = createWindow(`
      <button class="submit-btn">提交</button>
      <div role="dialog">
        <div>还有3道题没有作答</div>
        <button>我知道了</button>
      </div>
    `);
    const clock = makeClock();
    const sleepFn = vi.fn(clock.sleepFn);
    await expect(
      waitForSubmitComplete({
        doc,
        win,
        nowFn: clock.nowFn,
        sleepFn,
        timeoutMs: 5000,
      }),
    ).resolves.toBe(false);
    expect(sleepFn).toHaveBeenCalledTimes(1);
  });

  it('re-clicks submit at most twice when no network request is observed', async () => {
    const { win, doc } = createWindow('<button class="submit-btn">提交</button><div>请稍候</div>');
    (win as unknown as { __unipusSubmitMonitor: object }).__unipusSubmitMonitor = {
      reqCount: 0,
      inFlight: 0,
      gradingPending: false,
      submitSucceeded: false,
      lastError: '',
      reset() {},
    };
    const clock = makeClock();
    const submitFn = vi.fn(async () => true);
    await expect(
      waitForSubmitComplete({
        doc,
        win,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
        submitFn,
        timeoutMs: 9000,
        gradingTimeoutMs: 9000,
        pollMs: 500,
      }),
    ).resolves.toBe(false);
    expect(submitFn).toHaveBeenCalledTimes(2);
  });

  it('finds next-page buttons and builds signatures/hashes', () => {
    const { doc } = createWindow(`
      <button disabled>下一题</button>
      <button>下一题</button>
      <button>提交</button>
    `);
    expect(findNextPageButton(doc)?.textContent).toBe('下一题');

    const questions: Question[] = [
      {
        number: 1,
        text: 'What is the answer?',
        q_type: QuestionType.SINGLE_CHOICE,
        options: [
          { letter: 'A', text: 'Alpha' },
          { letter: 'B', text: 'Beta' },
        ],
      },
    ];
    const signature = generateQuestionsSignature(questions);
    expect(signature).toMatch(/^[0-9a-f]{16}$/);
    expect(generateQuestionsSignature([])).toBe('empty');
    expect(
      generateQuestionsSignature([{ ...questions[0], text: 'Different' }]),
    ).not.toBe(signature);

    const recordPage1 = generateQuestionsSignature([
      {
        number: 1,
        text: '跟读录音',
        q_type: QuestionType.RECORD,
        record_items: [{ text: '1. First sentence.', prompt: '' }],
      },
    ]);
    const recordPage2 = generateQuestionsSignature([
      {
        number: 1,
        text: '跟读录音',
        q_type: QuestionType.RECORD,
        record_items: [{ text: '8. Eighth sentence.', prompt: '' }],
      },
    ]);
    expect(recordPage2).not.toBe(recordPage1);

    const hash = generateContentHash('chapter', 'tab', 0, -1, 'Read the passage');
    expect(hash.split('|')).toHaveLength(5);
    expect(hash.split('|')[4]).toMatch(/^[0-9a-f]{16}$/);
    expect(generateContentHash('chapter', 'tab', 0, -1, '')).toContain(
      '|no_direction',
    );

    const { doc: mediaDoc } = createWindow('<div id="v"><video src="https://cdn.unipus.cn/a.mp4"></video></div>');
    const vidQ: Question = {
      number: 1,
      text: 'Watch',
      q_type: QuestionType.VIDEO,
      element: mediaDoc.getElementById('v')!,
    };
    const sigOnce = generateQuestionsSignature([vidQ]);
    const sigManual = generateQuestionsSignature([{
      ...vidQ,
      text: 'Watch|https://cdn.unipus.cn/a.mp4',
      element: undefined,
    }]);
    expect(sigOnce).toBe(sigManual);
  });

  it('checks the current lock state before opening a task', async () => {
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout"><span class="taskTypeName">Task A</span><span class="taskPassStateTip">已锁定</span></div>
    `);
    const task = makeTask({ l1_title: 'Task A', section: '' });
    const click = vi.fn();
    const options = { doc, win, click, verifyOpenMs: 0, sleepFn: async () => {} };
    await expect(openCatalogTask(task, options)).resolves.toBe('locked');
    expect(click).not.toHaveBeenCalled();
    doc.querySelector('.taskPassStateTip')!.textContent = '未开始';
    await expect(openCatalogTask(task, options)).resolves.toBe('opened');
    expect(click).toHaveBeenCalledOnce();
  });

  it('waits for transient placeholder locked status to settle when task was scanned as todo', async () => {
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout"><span class="taskTypeName">Task A</span><span class="taskPassStateTip">已锁定</span></div>
    `);
    const task = makeTask({ l1_title: 'Task A', section: '', status: 'todo' });
    const click = vi.fn();
    let ticks = 0;
    const nowFn = () => ticks * 200;
    const sleepFn = async () => {
      ticks += 1;
      if (ticks === 2) {
        doc.querySelector('.taskPassStateTip')!.textContent = '未开始';
      }
    };
    await expect(
      openCatalogTask(task, { doc, win, click, verifyOpenMs: 0, nowFn, sleepFn }),
    ).resolves.toBe('opened');
    expect(click).toHaveBeenCalledOnce();
  });

  it('opens the correct same-name task through unit selection', async () => {
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer">
        <div id="id-u1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
      </div>
      <div class="unitTitle">Unit 1</div>
      <div class="taskItemInnerLayout"><span class="taskTypeName">Task A</span><span class="taskPassStateTip">已完成</span></div>
      <div class="taskItemInnerLayout"><span class="taskTypeName">Task A</span><span class="taskPassStateTip">已完成</span></div>
    `);
    const clicks: number[] = [];
    doc.querySelectorAll('.taskTypeName').forEach((name, index) => {
      name.addEventListener('click', () => clicks.push(index));
    });
    const task = makeTask({
      l1_title: 'Task A',
      section: '',
      _unit_id: 'u1',
      _name_occurrence: 1,
    });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('opened');
    expect(clicks).toEqual([1]);

    const missingUnit = makeTask({
      l1_title: 'Task A',
      _unit_id: 'missing',
      _name_occurrence: 0,
    });
    await expect(
      openCatalogTask(missingUnit, {
        doc,
        win,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('skipped');
    expect(clicks).toEqual([1]);

    const wrongOccurrence = makeTask({
      l1_title: 'Task A',
      _unit_id: 'u1',
      _name_occurrence: 5,
    });
    await expect(
      openCatalogTask(wrongOccurrence, {
        doc,
        win,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('skipped');

    const wrongSection = makeTask({
      l1_title: 'Task A',
      section: 'Reading',
      _unit_id: 'u1',
      _name_occurrence: 0,
    });
    await expect(
      openCatalogTask(wrongSection, {
        doc,
        win,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('skipped');
    expect(clicks).toEqual([1]);
  });

  it('waits for the SPA to render the unit container before clicking', async () => {
    // 复现：DOMContentLoaded 时 React 还没渲染，直接找单元会 0ms 全部跳过
    const { win, doc } = createWindow();
    const clicks: string[] = [];
    setTimeout(() => {
      doc.body.innerHTML = `
        <div class="unitTabScrollContainer">
          <div id="id-u1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
        </div>
        <div class="unitTitle">Unit 1</div>
        <div class="taskItemInnerLayout">
          <span class="taskTypeName">Quiz</span>
          <span class="taskPassStateTip">未开始</span>
        </div>`;
      doc.querySelector('.taskTypeName')?.addEventListener('click', () => {
        clicks.push('Quiz');
      });
    }, 100);
    const task = makeTask({
      l1_title: 'Quiz',
      unit_label: 'Unit 1',
      _unit_id: 'u1',
      _name_occurrence: 0,
    });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        verifyOpenMs: 0,
        waitForUnitsMs: 5000,
        waitForTasksMs: 5000,
        sleepFn: (ms) =>
          new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      }),
    ).resolves.toBe('opened');
    expect(clicks).toEqual(['Quiz']);
  });

  it('falls back to unit_label when the unit id does not match', async () => {
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer">
        <div id="id-u1-tab" class="tab"><span class="unitName">Unit 1</span></div>
        <div id="id-u2-tab" class="tab" aria-selected="true"><span class="unitName">Unit 2</span></div>
      </div>
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Task A</span>
        <span class="taskPassStateTip">未开始</span>
      </div>
    `);
    const clicked: (string | null)[] = [];
    doc
      .querySelectorAll('.unitTabScrollContainer > *')
      .forEach((tab) => tab.addEventListener('click', () => clicked.push(tab.id)));

    // unit id 不存在 → 按 unit_label 兜底
    const byLabel = makeTask({
      l1_title: 'Task A',
      unit_label: 'Unit 2',
      _unit_id: 'missing-id',
    });
    await expect(
      openCatalogTask(byLabel, {
        doc,
        win,
        verifyOpenMs: 0,
        nowFn: () => 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('opened');
    expect(clicked).toEqual(['id-u2-tab']);

    // 索引与展示名矛盾时，精确匹配 unit_label 的 tab 优先
    const byIndexConflict = makeTask({
      l1_title: 'Task A',
      unit_label: 'Unit 2',
      _unit_idx: 0,
    });
    await expect(
      openCatalogTask(byIndexConflict, {
        doc,
        win,
        verifyOpenMs: 0,
        nowFn: () => 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('opened');
    expect(clicked).toEqual(['id-u2-tab', 'id-u2-tab']);
  });

  it('captures window.open during the click and opens the task in the same tab', async () => {
    // 复现：目录页在点击处理器里异步 window.open，被 Chrome/Edge 弹窗拦截 → 页面不动
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Quiz</span>
        <span class="taskPassStateTip">未开始</span>
      </div>
    `);
    let openCalls = 0;
    doc.querySelector('.taskTypeName')!.addEventListener('click', () => {
      openCalls += 1;
      win.open('https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824#quiz');
    });
    const task = makeTask({ l1_title: 'Quiz' });
    await expect(
      openCatalogTask(task, { doc, win, sleepFn: async () => {} }),
    ).resolves.toBe('opened');
    expect(openCalls).toBe(1);
    expect(win.location.href).toContain('#quiz');
  });

  it('returns not_opened when the click neither navigates nor changes the page', async () => {
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Quiz</span>
        <span class="taskPassStateTip">未开始</span>
      </div>
    `);
    const clock = makeClock();
    const { messages, logger } = makeLogger();
    const task = makeTask({ l1_title: 'Quiz' });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        logger,
        verifyOpenMs: 4000,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      }),
    ).resolves.toBe('not_opened');
    expect(clock.current()).toBeGreaterThanOrEqual(4000);
    expect(messages.some((message) => message.includes('页面无反应'))).toBe(true);
  });

  it('does not report a failed click when directory teardown interrupts verification', async () => {
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout"><span class="taskTypeName">Practicing</span></div>
    `);
    const controller = new AbortController();
    const { messages, logger } = makeLogger();
    await expect(openCatalogTask(makeTask({ l1_title: 'Practicing' }), {
      doc,
      win,
      logger,
      signal: controller.signal,
      click: () => {
        win.dispatchEvent(new win.Event('pagehide'));
        controller.abort();
      },
    })).resolves.toBe('skipped');
    expect(messages.some((message) => message.includes('页面无反应'))).toBe(false);
  });

  it('treats a pagehide event as a confirmed open even if the signal aborts', async () => {
    // 同标签页跳转：浏览器先发 `pagehide`（runner.dispose 随后 abort），
    // 这必须优先于 `signal.aborted` 判定为已打开，否则 `activeTaskId` 会被误清空。
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Quotation</span>
        <span class="taskPassStateTip">未开始</span>
      </div>
    `);
    const controller = new AbortController();
    const clock = makeClock();
    // 浏览器在点击后的下一个任务才发 `pagehide`，随后 `dispose()` 才 abort；
    // 真实 `sleep(ms, signal)` 会因 abort 直接 reject。
    let firstPoll = true;
    const sleepFn = async (ms: number): Promise<void> => {
      clock.advance(ms);
      if (firstPoll) {
        firstPoll = false;
        win.dispatchEvent(new win.Event('pagehide'));
        controller.abort();
        throw new Error('AbortError');
      }
    };
    const task = makeTask({ l1_title: 'Quotation' });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        signal: controller.signal,
        verifyOpenMs: 4000,
        nowFn: clock.nowFn,
        sleepFn,
      }),
    ).resolves.toBe('opened');
    expect(clock.current()).toBe(150);
  });

  it('expands a collapsed chapter before clicking the task', async () => {
    const { win, doc } = createWindow(`
      <div class="ant-collapse-item">
        <div class="ant-collapse-header">Reading</div>
        <div class="ant-collapse-content" style="display:none">
          <div class="taskItemInnerLayout">
            <span class="taskTypeName">Quiz</span>
            <span class="taskPassStateTip">未开始</span>
          </div>
        </div>
      </div>
    `);
    const events: string[] = [];
    doc.querySelector('.ant-collapse-header')!.addEventListener('click', () => {
      events.push('expand');
      doc.querySelector('.ant-collapse-item')!.classList.add('ant-collapse-item-active');
      (doc.querySelector('.ant-collapse-content') as HTMLElement).style.display = 'block';
    });
    doc.querySelector('.taskTypeName')!.addEventListener('click', () => {
      events.push('task');
    });
    const task = makeTask({ l1_title: 'Quiz', section: 'Reading' });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('opened');
    expect(events).toEqual(['expand', 'task']);
  });

  it('returns not_ready when the unit container never renders', async () => {
    const { win, doc } = createWindow();
    const clock = makeClock();
    const { messages, logger } = makeLogger();
    const task = makeTask({ l1_title: 'Quiz', unit_label: 'Unit 1', _unit_id: 'u1' });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        logger,
        waitForUnitsMs: 3000,
        nowFn: clock.nowFn,
        sleepFn: clock.sleepFn,
      }),
    ).resolves.toBe('not_ready');
    expect(clock.current()).toBeGreaterThanOrEqual(3000);
    expect(messages.some((message) => message.includes('加载超时'))).toBe(true);
  });

  it('PublishTaskScope captures heading ranges and rejects out-of-bounds', () => {
    const { doc } = createWindow(
      `<div class="editor-content">
        <h1 data-lexical-node-anchor="h1-a">Task A</h1>
        <div id="g1" data-lexical-node-type="question-block" data-lexical-node-anchor="b1" data-ipublish-question-group-type="single_choice_group"></div>
        <div id="g2" data-lexical-node-type="question-block" data-lexical-node-anchor="b2" data-ipublish-question-group-type="single_choice_group"></div>
        <h2 data-lexical-node-anchor="h2-b">Section B</h2>
        <div id="g3" data-lexical-node-type="question-block" data-lexical-node-anchor="b3" data-ipublish-question-group-type="single_choice_group"></div>
        <h1 data-lexical-node-anchor="h1-c">Task C</h1>
        <div id="g4" data-lexical-node-type="question-block" data-lexical-node-anchor="b4" data-ipublish-question-group-type="single_choice_group"></div>
      </div>`,
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc',
    );
    const scope = PublishTaskScope.capture(doc, 'h1-a');
    expect(scope.startAnchor).toBe('h1-a');
    expect(scope.endAnchor).toBe('h1-c');
    expect(scope.title).toBe('Task A');
    expect(scope.blockOnly).toBe(false);

    const groups = ['g1', 'g2', 'g3', 'g4'].map(
      (id) => doc.getElementById(id) as Element,
    );
    expect(scope.select(doc, groups)).toEqual(groups.slice(0, 3));

    // 标题区间之外的题组不会返回
    expect(scope.select(doc, [groups[3]])).toEqual([]);

    // 末尾锚点被移除 → 返回 null（防越界）
    doc.querySelector('[data-lexical-node-anchor="h1-c"]')?.remove();
    expect(scope.select(doc, groups)).toBeNull();

    // URL 不一致 → null
    const fresh = createWindow(
      '<div data-lexical-node-type="question-block" data-lexical-node-anchor="b"></div>',
      'https://ucontent.unipus.cn/a',
    );
    const blockScope = PublishTaskScope.capture(fresh.doc, 'b');
    blockScope.documentUrl = 'https://ucontent.unipus.cn/other';
    expect(blockScope.select(fresh.doc, [fresh.doc.querySelector('[data-lexical-node-anchor="b"]') as Element])).toBeNull();
  });

  it('PublishTaskScope block anchors only include the block itself', () => {
    const { doc } = createWindow(
      `<div class="editor-content">
        <h1 data-lexical-node-anchor="h1-a">Task A</h1>
        <div id="g1" data-lexical-node-type="question-block" data-lexical-node-anchor="b1" data-ipublish-question-group-type="single_choice_group"></div>
        <div id="g2" data-lexical-node-type="question-block" data-lexical-node-anchor="b2" data-ipublish-question-group-type="single_choice_group"></div>
      </div>`,
    );
    const scope = PublishTaskScope.capture(doc, 'b1');
    expect(scope.blockOnly).toBe(true);
    expect(scope.title).toBe('');
    const g1 = doc.getElementById('g1') as Element;
    const g2 = doc.getElementById('g2') as Element;
    expect(scope.select(doc, [g1, g2])).toEqual([g1]);
  });

  it('PublishTaskScope.select dynamically recomputes upper bound when next sibling heading is lazy-mounted', () => {
    const { doc } = createWindow(
      `<div class="editor-content">
        <h1 data-lexical-node-anchor="h1-a">Task A</h1>
        <div id="g1" data-ipublish-question-group-type="single_choice_group"></div>
      </div>`,
    );
    const scope = PublishTaskScope.capture(doc, 'h1-a');
    expect(scope.endAnchor).toBe('');

    const editor = doc.querySelector('.editor-content')!;
    const nextHeading = doc.createElement('h1');
    nextHeading.setAttribute('data-lexical-node-anchor', 'h1-b');
    nextHeading.textContent = 'Task B';
    const g2 = doc.createElement('div');
    g2.id = 'g2';
    g2.setAttribute('data-ipublish-question-group-type', 'single_choice_group');
    editor.appendChild(nextHeading);
    editor.appendChild(g2);

    const g1 = doc.getElementById('g1')!;
    expect(scope.select(doc, [g1, g2])).toEqual([g1]);
  });

  it('PublishTaskScope.captureVisible works without layout (JSDOM fallback)', () => {
    const { doc } = createWindow(
      `<div class="editor-content">
        <h1 data-lexical-node-anchor="h1-a">Task A</h1>
        <div data-lexical-node-type="question-block" data-lexical-node-anchor="b1" data-ipublish-question-group-type="single_choice_group"></div>
        <div data-lexical-node-type="question-block" data-lexical-node-anchor="b2" data-ipublish-question-group-type="single_choice_group"></div>
      </div>`,
    );
    const scope = PublishTaskScope.captureVisible(doc);
    expect(scope.blockOnly).toBe(true);
    expect(scope.startAnchor).toBe('b1');
    expect(scope.title).toBe('Task A');

    const empty = createWindow('<div class="editor-content"><h1>Empty</h1></div>');
    expect(() => PublishTaskScope.captureVisible(empty.doc)).toThrow(/当前视口没有题目/);
  });
});

// --------------------------------------------------------------------------- //
// session store
// --------------------------------------------------------------------------- //

describe('SessionStore', () => {
  beforeEach(() => {
    resetGmMemoryForTest();
  });

  afterEach(() => {
    resetGmMemoryForTest();
  });

  function buildTasks(): CatalogTask[] {
    return [
      makeTask({ id: 'task-0', l1_title: 'Required Todo', is_compulsory: true, status: 'todo', is_scored: true }),
      makeTask({ id: 'task-1', l1_title: 'Required Done', is_compulsory: true, status: 'done', is_scored: true }),
      makeTask({ id: 'task-2', l1_title: 'Optional Todo', is_compulsory: false, status: 'todo', is_scored: true }),
      makeTask({ id: 'task-3', l1_title: 'Ungraded Todo', is_compulsory: true, status: 'todo', is_scored: false }),
    ];
  }

  it('starts each scan empty and selects pending compulsory tasks on request', () => {
    const store = new SessionStore({ autoLoad: true });
    store.setTasks(buildTasks());
    expect(store.selectedIds).toEqual([]);
    store.selectTasks('pending', store.tasks.map((task) => String(task.id)));
    expect(store.selectedIds).toEqual(['task-0', 'task-3']);

    store.setExcludeUngraded(true);
    expect(store.selectedIds).toEqual(['task-0']);
    store.setTasks(buildTasks());
    expect(store.selectedIds).toEqual([]);
  });

  it('splits ten minutes across three selected pages and excludes paused / foreign-tab time', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    const ids = ['task-0', 'task-2', 'task-3'];
    const original = store.tasks.map((task) => [task.status, task.score]);
    const plan = buildStudyPlan({ kind: 'batch', ids, totalMs: 600_000, rng: () => 0.5 });
    store.startBatch('directory', plan);
    store.claimOwnership('tab');
    expect(store.state.totalCount).toBe(3);
    expect(store.state.completedCount).toBe(0);
    for (const segment of plan.segments) {
      store.setActiveTask(segment.taskId);
      store.recordStudyTime(segment.taskId, 'tab', 100_000);
      store.setStudyPaused(true);
      store.recordStudyTime(segment.taskId, 'tab', 60_000);
      store.setStudyPaused(false);
      store.recordStudyTime(segment.taskId, 'other', 60_000);
      expect(store.state.activeTaskId).toBe(segment.taskId);
      const flushed = store.recordStudyTime(segment.taskId, 'tab', segment.targetMs);
      expect(flushed.segmentDone).toBe(true);
      expect(store.state.activeTaskId).toBe('');
    }
    expect(store.load().study?.elapsedMs).toBe(600_000);
    expect(store.state.completedCount).toBe(3);
    expect(store.tasks.map((task) => [task.status, task.score])).toEqual(original);
  });

  it('study + submit keeps the segment pending until submit completes, then advances', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    store.setSelection(['task-0', 'task-2'], true);
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['task-0', 'task-2'],
      totalMs: 600_000,
      submitAfterSegment: true,
      rng: () => 0.5,
    });
    expect(plan.submitAfterSegment).toBe(true);
    store.startBatch('directory', plan);
    store.claimOwnership('tab');
    store.setActiveTask('task-0');

    // 时长没满：不进入待提交
    expect(store.recordStudyTime('task-0', 'tab', 100_000).segmentDone).toBe(false);
    // 挂满：停留在当前段等待提交，不推进 currentIndex / completedCount
    const filled = store.recordStudyTime('task-0', 'tab', 500_000);
    expect(filled.segmentDone).toBe(true);
    expect(store.state.study?.segments[0].submitState).toBe('pending');
    expect(store.state.study?.currentIndex).toBe(0);
    expect(store.state.completedCount).toBe(0);
    expect(store.state.activeTaskId).toBe('task-0');
    expect(studyHasPendingSubmit(store.state.study)).toBe(true);
    // 提交阶段不再累计时长
    store.recordStudyTime('task-0', 'tab', 5_000);
    expect(store.state.study?.elapsedMs).toBe(300_000);

    // 重新读盘后开关与待提交状态保留（刷新 / 断点续挂依赖）
    const reloaded = new SessionStore();
    expect(reloaded.state.study?.submitAfterSegment).toBe(true);
    expect(reloaded.state.study?.segments[0].submitState).toBe('pending');
    expect(studyHasPendingSubmit(reloaded.state.study)).toBe(true);

    // 提交完成：记录成绩并推进到下一段；勾选不变、进度不重复累加
    store.completeStudySubmit('task-0', 'done', 96);
    const state = store.state;
    expect(state.study?.segments[0].submitState).toBe('done');
    expect(state.study?.currentIndex).toBe(1);
    expect(state.completedCount).toBe(1);
    expect(state.activeTaskId).toBe('');
    expect(state.tasks.find((task) => task.id === 'task-0')?.status).toBe('done');
    expect(state.tasks.find((task) => task.id === 'task-0')?.session_score).toBe(96);
    expect(state.selectedIds).toEqual(['task-0', 'task-2']);
    expect(studyHasPendingSubmit(state.study)).toBe(false);

    // 失败 / 跳过同样推进分段，但不把任务标成完成
    store.setActiveTask('task-2');
    store.recordStudyTime('task-2', 'tab', 300_000);
    expect(studyHasPendingSubmit(store.state.study)).toBe(true);
    store.completeStudySubmit('task-2', 'failed');
    expect(store.state.study?.segments[1].submitState).toBe('failed');
    expect(store.state.study?.currentIndex).toBe(2);
    expect(store.state.completedCount).toBe(2);
    expect(store.state.failedIds).toContain('task-2');
    expect(store.state.tasks.find((task) => task.id === 'task-2')?.status).not.toBe('done');
  });

  it('resumeStudyPlan allows a pending submit even on the last fully-elapsed segment', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['task-0'],
      totalMs: 60_000,
      submitAfterSegment: true,
    });
    store.startBatch('directory', plan);
    store.claimOwnership('tab');
    store.setActiveTask('task-0');
    store.recordStudyTime('task-0', 'tab', 60_000);
    expect(store.state.study?.elapsedMs).toBe(60_000);
    expect(studyHasPendingSubmit(store.state.study)).toBe(true);
    store.stop();
    expect(store.resumeStudyPlan('directory')).toBe(true);
    expect(store.running).toBe(true);
    expect(studyHasPendingSubmit(store.state.study)).toBe(true);

    // 提交完成后（无待提交）才拒绝恢复
    store.claimOwnership('tab');
    store.completeStudySubmit('task-0', 'done', 100);
    store.stop();
    expect(store.resumeStudyPlan('directory')).toBe(false);
  });

  it('buildStudyPlan keeps the jittered segment total strictly equal to totalMs', () => {
    const values = [0.9, 0.1, 0.7, 0.35, 0.62];
    let cursor = 0;
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['a', 'b', 'c', 'd', 'e'],
      totalMs: 1_800_000,
      rng: () => values[cursor++ % values.length],
    });
    expect(plan.kind).toBe('batch');
    expect(plan.ids).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(plan.segments.map((segment) => segment.taskId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(plan.segments.reduce((sum, segment) => sum + segment.targetMs, 0)).toBe(1_800_000);
    expect(studyBoundary(plan, 5)).toBe(1_800_000);
    expect(new Set(plan.segments.map((segment) => segment.targetMs)).size).toBeGreaterThan(1);
    for (const segment of plan.segments) {
      expect(segment.targetMs).toBeGreaterThan(0);
      expect(segment.elapsedMs).toBe(0);
    }
    expect(plan.currentIndex).toBe(0);
    expect(plan.elapsedMs).toBe(0);
    expect(plan.paused).toBe(false);
    expect(plan.muteMedia).toBe(true);
    // 去重 + 过滤空 id
    expect(
      buildStudyPlan({ kind: 'batch', ids: ['a', 'a', '', 'b'], totalMs: 600_000, rng: () => 0.5 })
        .ids,
    ).toEqual(['a', 'b']);
  });

  it('buildStudyPlan samples evenly when short durations would starve every task', () => {
    const ids = Array.from({ length: 40 }, (_, index) => `t${index}`);
    // 40 题 × 45s 最短停留 = 30min，10min 只够 13 段
    const plan = buildStudyPlan({ kind: 'batch', ids, totalMs: 600_000, rng: () => 0.5 });
    expect(plan.segments.length).toBe(13);
    expect(plan.ids.length).toBe(13);
    expect(new Set(plan.ids).size).toBe(13);
    expect(plan.ids[0]).toBe('t0');
    const indexes = plan.ids.map((id) => Number(id.slice(1)));
    for (let index = 1; index < indexes.length; index += 1) {
      expect(indexes[index]).toBeGreaterThan(indexes[index - 1]);
    }
    for (const segment of plan.segments) expect(segment.targetMs).toBeGreaterThanOrEqual(40_000);
    expect(plan.segments.reduce((sum, segment) => sum + segment.targetMs, 0)).toBe(600_000);
  });

  it('buildStudyPlan repeats round-robin segments when one task would exceed the cap', () => {
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['only'],
      totalMs: 3_600_000,
      rng: () => 0.5,
    });
    expect(plan.segments.length).toBe(5);
    expect(plan.segments.every((segment) => segment.taskId === 'only')).toBe(true);
    expect(plan.ids).toEqual(['only']);
    for (const segment of plan.segments) expect(segment.targetMs).toBeLessThanOrEqual(720_000);
    expect(plan.segments.reduce((sum, segment) => sum + segment.targetMs, 0)).toBe(3_600_000);

    // 两题 60min：每轮 2 段、每段 ≤ 12min → 至少 3 轮
    const pair = buildStudyPlan({
      kind: 'batch',
      ids: ['a', 'b'],
      totalMs: 3_600_000,
      rng: () => 0.5,
    });
    expect(pair.segments.length).toBeGreaterThan(2);
    expect(pair.segments.map((segment) => segment.taskId).slice(0, 4)).toEqual([
      'a',
      'b',
      'a',
      'b',
    ]);
    expect(pair.segments.reduce((sum, segment) => sum + segment.targetMs, 0)).toBe(3_600_000);
  });

  it('buildStudyPlan builds a single current-page segment', () => {
    const plan = buildStudyPlan({
      kind: 'current',
      ids: ['__current__'],
      totalMs: 90_000,
      muteMedia: false,
      currentTitle: 'Unit 1 · Reading',
    });
    expect(plan.kind).toBe('current');
    expect(plan.ids).toEqual([STUDY_CURRENT_TASK_ID]);
    expect(plan.segments).toEqual([
      { taskId: STUDY_CURRENT_TASK_ID, targetMs: 90_000, elapsedMs: 0 },
    ]);
    expect(plan.currentIndex).toBe(0);
    expect(plan.totalMs).toBe(90_000);
    expect(plan.elapsedMs).toBe(0);
    expect(plan.paused).toBe(false);
    expect(plan.muteMedia).toBe(false);
    expect(plan.currentTitle).toBe('Unit 1 · Reading');
    expect(studyCurrentSegment(plan)?.taskId).toBe(STUDY_CURRENT_TASK_ID);
    expect(studyRemainingSegmentMs(plan)).toBe(90_000);
    expect(studyCurrentSegment(null)).toBeNull();
    expect(studyRemainingSegmentMs(null)).toBe(0);
  });

  it('skipCurrentStudySegment redistributes unspent time and drops duplicate rounds', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['task-0', 'task-2', 'task-3'],
      totalMs: 600_000,
      rng: () => 0.5,
    });
    store.startBatch('directory', plan);
    store.claimOwnership('tab');
    store.setActiveTask('task-0');
    store.recordStudyTime('task-0', 'tab', 50_000);
    const result = store.skipCurrentStudySegment();
    const after = store.load().study!;
    expect(result).toEqual({ hasNext: true, remainingSegments: 2, redistributedMs: 150_000 });
    expect(after.segments[0].targetMs).toBe(50_000);
    expect(after.segments[0].skipped).toBe(true);
    expect(after.currentIndex).toBe(1);
    expect(after.segments[1].targetMs).toBe(275_000);
    expect(after.segments[2].targetMs).toBe(275_000);
    expect(after.segments.reduce((sum, segment) => sum + segment.targetMs, 0)).toBe(600_000);
    expect(after.elapsedMs).toBe(50_000);
    expect(store.state.activeTaskId).toBe('');
    expect(store.state.completedCount).toBe(1);

    // 轮播计划：跳过时把同 id 的后续轮次一起剔除，避免死循环重开同一个任务
    const rotated = new SessionStore();
    rotated.setTasks(buildTasks());
    rotated.startBatch(
      'directory',
      buildStudyPlan({ kind: 'batch', ids: ['task-0'], totalMs: 3_600_000, rng: () => 0.5 }),
    );
    rotated.claimOwnership('tab');
    rotated.setActiveTask('task-0');
    rotated.recordStudyTime('task-0', 'tab', 120_000);
    const dropped = rotated.skipCurrentStudySegment('task-0');
    const rotatedState = rotated.load().study!;
    expect(dropped.hasNext).toBe(false);
    expect(dropped.remainingSegments).toBe(0);
    expect(rotatedState.segments).toHaveLength(1);
    expect(rotatedState.segments[0].targetMs).toBe(120_000);
    expect(rotatedState.currentIndex).toBe(1);
    expect(rotatedState.elapsedMs).toBe(120_000);
  });

  it('resumeStudyPlan restores a stopped plan and refuses finished ones', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    const plan = buildStudyPlan({
      kind: 'batch',
      ids: ['task-0', 'task-2'],
      totalMs: 600_000,
      rng: () => 0.5,
    });
    store.startBatch('directory', plan);
    store.claimOwnership('tab');
    store.setActiveTask('task-0');
    store.recordStudyTime('task-0', 'tab', 100_000);
    store.stop();
    expect(store.running).toBe(false);
    expect(store.state.study?.elapsedMs).toBe(100_000);

    expect(
      store.resumeStudyPlan('https://ucloud.unipus.cn/app/cmgt/resource-detail/9'),
    ).toBe(true);
    expect(store.running).toBe(true);
    expect(store.mode).toBe('batch');
    expect(store.state.study?.paused).toBe(false);
    expect(store.state.activeTaskId).toBe('');
    expect(store.state.completedCount).toBe(0);
    expect(store.state.totalCount).toBe(2);
    expect(store.state.directoryUrl).toBe(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/9',
    );

    // 当前页计划恢复后 activeTaskId 回到占位 id
    const quick = new SessionStore();
    quick.startCurrentStudy(buildStudyPlan({ kind: 'current', ids: [], totalMs: 60_000 }));
    quick.setActiveTask('');
    quick.stop();
    expect(quick.resumeStudyPlan()).toBe(true);
    expect(quick.mode).toBe('quick');
    expect(quick.state.activeTaskId).toBe(STUDY_CURRENT_TASK_ID);

    // 已完成的计划不能恢复
    const finished = new SessionStore();
    finished.startCurrentStudy(buildStudyPlan({ kind: 'current', ids: [], totalMs: 60_000 }));
    finished.claimOwnership('tab');
    finished.recordStudyTime(STUDY_CURRENT_TASK_ID, 'tab', 60_000);
    finished.stop();
    expect(finished.resumeStudyPlan()).toBe(false);
  });

  it('migrates a legacy plain-id study plan on load without crashing', () => {
    gmSetValue(SESSION_STORAGE_KEY, {
      tasks: buildTasks(),
      selectedIds: ['task-0', 'task-2'],
      running: false,
      mode: 'batch',
      study: { ids: ['task-0', 'task-2'], totalMs: 600_000, elapsedMs: 350_000, paused: false },
    });
    const store = new SessionStore();
    const plan = store.state.study!;
    expect(plan.kind).toBe('batch');
    expect(plan.muteMedia).toBe(true);
    expect(plan.segments.map((segment) => segment.taskId)).toEqual(['task-0', 'task-2']);
    expect(plan.segments.map((segment) => segment.targetMs)).toEqual([300_000, 300_000]);
    expect(plan.segments.map((segment) => segment.elapsedMs)).toEqual([300_000, 50_000]);
    expect(plan.currentIndex).toBe(1);
    expect(studyCurrentSegment(plan)?.taskId).toBe('task-2');
    expect(studyRemainingSegmentMs(plan)).toBe(250_000);
    expect(plan.totalMs).toBe(600_000);
    expect(plan.elapsedMs).toBe(350_000);

    // 新结构重新读盘后保持原样
    const reloaded = new SessionStore();
    expect(reloaded.state.study?.segments).toEqual(plan.segments);
    expect(reloaded.state.study?.currentIndex).toBe(1);

    // 脏数据不该让 normalize 崩掉
    gmSetValue(SESSION_STORAGE_KEY, { study: { ids: 'nope', totalMs: -1 } });
    expect(new SessionStore().state.study).toBeNull();
    gmSetValue(SESSION_STORAGE_KEY, { study: { ids: ['x'], totalMs: 1000, segments: 'bad' } });
    expect(new SessionStore().state.study?.segments).toHaveLength(1);
  });

  it('clearStudyPlan only wipes the plan when the session is idle', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    store.startCurrentStudy(buildStudyPlan({ kind: 'current', ids: [], totalMs: 60_000 }));
    store.clearStudyPlan();
    expect(store.state.study).not.toBeNull();
    store.stop();
    store.clearStudyPlan();
    expect(store.state.study).toBeNull();
  });

  it('validates setSelection against selectableTask', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    store.setSelection(['task-1'], true);
    expect(store.selectedIds).toContain('task-1');

    store.setExcludeUngraded(true);
    store.setSelection(['task-3'], true);
    expect(store.selectedIds).not.toContain('task-3');

    // 取消勾选不受 selectableTask 限制
    store.setSelection(['task-3'], false);
    expect(store.selectedIds).not.toContain('task-3');
    expect(store.selectedIds).toContain('task-1');
  });

  it('supports all / required / pending / none selection modes', () => {
    const store = new SessionStore();
    const tasks = buildTasks();
    store.setTasks(tasks);
    const ids = tasks.map((task) => String(task.id));

    store.selectTasks('all', ids);
    expect(store.selectedIds.sort()).toEqual(ids.slice().sort());

    store.selectTasks('required', ids);
    expect(store.selectedIds.sort()).toEqual(['task-0', 'task-1', 'task-3']);

    store.selectTasks('pending', ids);
    expect(store.selectedIds.sort()).toEqual(['task-0', 'task-3']);

    store.selectTasks('none', ids);
    expect(store.selectedIds).toEqual([]);
  });

  it('keeps resume semantics: done/skipped unselect, failed keeps selection', () => {
    const store = new SessionStore();
    const tasks = buildTasks();
    store.setTasks(tasks);
    store.selectTasks('all', tasks.map((task) => String(task.id)));
    store.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');

    store.markTaskDone('task-0', 88, true);
    expect(store.selectedIds).not.toContain('task-0');
    expect(tasks[0].status).toBe('done');
    expect(tasks[0].session_score).toBe(88);
    expect(tasks[0].score_abnormal).toBe(true);
    expect(store.snapshot.completedCount).toBe(1);

    store.markTaskSkipped('task-1', 'record');
    expect(store.selectedIds).not.toContain('task-1');
    expect(tasks[1].status).toBe('done'); // 原 status 是 done，保持不变
    expect(tasks[1].skip_reason).toBe('record');
    expect(store.snapshot.completedCount).toBe(2);

    store.markTaskFailed('task-2');
    expect(store.selectedIds).toContain('task-2');
    expect(store.snapshot.completedCount).toBe(2);
    expect(store.getNextSelectedTask()?.id).toBe('task-2');
  });

  it('does not change status when skipping a todo task', () => {
    const store = new SessionStore();
    const task = makeTask({ id: 'only', status: 'todo' });
    store.setTasks([task]);
    store.markTaskSkipped('only', 'no_answer');
    expect(task.status).toBe('todo');
    expect(store.selectedIds).not.toContain('only');
  });

  it('persists and reloads the whole session (DOM refs stripped)', () => {
    const store = new SessionStore({ now: () => 1000 });
    store.setTasks(buildTasks());
    store.setSelection(['task-0', 'task-3'], true);
    store.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    store.setActiveTask('task-0', 2, 'retry later');
    store.requestPendingScan(true);
    store.save();

    expect(SESSION_STORAGE_KEY).toBe('unipus.session.v1');
    const loaded = new SessionStore({ now: () => 2000 });
    expect(loaded.tasks).toHaveLength(4);
    expect(loaded.selectedIds).toEqual(['task-0', 'task-3']);
    expect(loaded.running).toBe(true);
    expect(loaded.mode).toBe('batch');
    expect(loaded.snapshot.directoryUrl).toBe(
      'https://ucloud.unipus.cn/app/cmgt/resource-detail/1',
    );
    expect(loaded.snapshot.activeTaskId).toBe('task-0');
    expect(loaded.snapshot.activeTaskRetries).toBe(2);
    expect(loaded.snapshot.activeTaskRetryHint).toBe('retry later');
    expect(loaded.snapshot.pendingScanUnitOnly).toBe(true);
    expect(loaded.tasks[0]._element).toBeNull();
    expect(loaded.snapshot.updatedAt).toBe(1000);
  });

  it('handles quick start / stop / freshness', () => {
    let now = 1000;
    const store = new SessionStore({ now: () => now });
    store.setTasks(buildTasks());
    store.setSelection(['task-0', 'task-3'], true);
    store.startBatch('directory');
    expect(store.snapshot.totalCount).toBe(2);

    store.startQuick();
    expect(store.mode).toBe('quick');
    expect(store.snapshot.totalCount).toBe(0);

    expect(store.isSessionFresh(500)).toBe(true);
    now = 2000;
    expect(store.isSessionFresh(500)).toBe(false);
    now = 1300;
    expect(store.isSessionFresh(500)).toBe(true);

    store.stop();
    expect(store.running).toBe(false);
    expect(store.mode).toBeNull();
    expect(store.snapshot.activeTaskId).toBe('');
  });

  it('ignores invalid selection payloads without throwing', () => {
    const store = new SessionStore();
    store.setTasks(buildTasks());
    store.setSelection(['task-0', 'task-3'], true);
    expect(() => store.setSelection('nope' as unknown as string[], true)).not.toThrow();
    expect(() =>
      store.selectTasks('bad' as unknown as 'all', ['task-0']),
    ).not.toThrow();
    expect(store.selectedIds).toEqual(['task-0', 'task-3']);
  });

  it('never overwrites another tab\'s write (load before every write, P0-1)', () => {
    const tabA = new SessionStore();
    // B 在 A 写入之前构造：内存里是空快照，模拟真实双标签页
    const staleB = new SessionStore();
    expect(staleB.tasks).toHaveLength(0);

    tabA.setTasks(buildTasks());
    tabA.setSelection(['task-0', 'task-3'], true);
    tabA.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');

    // B 的写盘不能把 A 的 tasks / selectedIds / running / totalCount 抹掉
    staleB.setActiveTask('task-0', 0, 'hint from B');
    const afterB = new SessionStore();
    expect(afterB.tasks).toHaveLength(4);
    expect(afterB.selectedIds).toEqual(['task-0', 'task-3']);
    expect(afterB.running).toBe(true);
    expect(afterB.state.totalCount).toBe(2);
    expect(afterB.state.activeTaskId).toBe('task-0');

    // A 写入完成状态后，B 的第二次写盘不能把它回滚
    tabA.markTaskDone('task-0', 88);
    staleB.setActiveTask('task-0');
    const afterDone = new SessionStore();
    expect(afterDone.tasks.find((task) => task.id === 'task-0')?.status).toBe('done');
    expect(afterDone.state.completedCount).toBe(1);
    expect(afterDone.selectedIds).toEqual(['task-3']);
  });

  it('keeps markTaskDone idempotent so progress never exceeds the total (P1-9)', () => {
    const store = new SessionStore({ now: () => 1000 });
    store.setTasks(buildTasks());
    store.setSelection(['task-0', 'task-3'], true);
    store.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    expect(store.state.totalCount).toBe(2);

    store.markTaskDone('task-0', 90);
    expect(store.state.completedCount).toBe(1);
    // 两个标签页重复上报同一任务 → 不再递增
    store.markTaskDone('task-0', 90);
    expect(store.state.completedCount).toBe(1);
    store.markTaskDone('task-0', 12);
    expect(store.state.completedCount).toBe(1);
    // 已被覆盖的成绩也不能回滚成第二次的旧分数
    expect(store.state.tasks.find((task) => task.id === 'task-0')?.session_score).toBe(90);

    store.markTaskDone('task-3', 70);
    expect(store.state.completedCount).toBe(2);
    expect(store.state.completedCount).toBeLessThanOrEqual(store.state.totalCount);
  });

  it('handoff releases the lock but keeps running / selections (P0-4)', () => {
    const store = new SessionStore({ now: () => 1000 });
    store.setTasks(buildTasks());
    store.setSelection(['task-0', 'task-3'], true);
    store.startBatch('https://ucloud.unipus.cn/app/cmgt/resource-detail/1');
    expect(store.claimOwnership('tab-a', 15000)).toBe(true);

    store.handoff('tab-a');
    expect(store.state.ownerTabId).toBe('');
    expect(store.state.ownerHeartbeat).toBe(0);
    expect(store.running).toBe(true);
    expect(store.mode).toBe('batch');
    expect(store.selectedIds).toEqual(['task-0', 'task-3']);
    // 交接写回 updatedAt，供新页面判断会话新鲜度
    expect(store.state.updatedAt).toBe(1000);
    // 其他标签页能立即接力
    expect(store.claimOwnership('tab-b', 15000)).toBe(true);
    expect(store.isOwnedBy('tab-b', 15000)).toBe(true);
  });

  it('falls back to element id when data-lexical-node-anchor is empty (P2-2)', () => {
    const { doc } = createWindow(
      `<div class="editor-content">
        <h1 data-lexical-node-anchor="h1-a">Task A</h1>
        <div id="b-empty" data-lexical-node-type="question-block" data-lexical-node-anchor="" data-ipublish-question-group-type="single_choice_group"></div>
      </div>`,
      'https://ucontent.unipus.cn/publishpc_default/pc.html#/course-v3:abc',
    );
    const scope = PublishTaskScope.captureVisible(doc);
    expect(scope.startAnchor).toBe('b-empty');
    expect(scope.blockOnly).toBe(true);
    expect(scope.title).toBe('Task A');
  });
});

// --------------------------------------------------------------------------- //
// navigator round-4 regressions
// --------------------------------------------------------------------------- //

describe('navigator round-4 regressions', () => {
  const twoSectionHtml = `
    <div class="unitTabScrollContainer">
      <div id="id-u1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
    </div>
    <div class="unitTitle">Unit 1</div>
    <div class="ant-collapse">
      <div class="ant-collapse-header">Listening</div>
      <div class="ant-collapse-content">
        <div class="taskItemInnerLayout"><span class="taskTypeName">Quiz</span><span class="taskPassStateTip">未开始</span></div>
      </div>
    </div>
    <div class="ant-collapse">
      <div class="ant-collapse-header">Reading</div>
      <div class="ant-collapse-content">
        <div class="taskItemInnerLayout"><span class="taskTypeName">Quiz</span><span class="taskPassStateTip">未开始</span></div>
      </div>
    </div>
  `;

  it('counts same-name tasks across sections without index skew (P0)', async () => {
    const { win, doc } = createWindow(twoSectionHtml);
    const clicks: number[] = [];
    doc.querySelectorAll('.taskTypeName').forEach((name, index) => {
      name.addEventListener('click', () => clicks.push(index));
    });
    const { logger } = makeLogger();

    // `_name_occurrence` 按整个 Unit 内的同名序号计数（0 = Listening, 1 = Reading），
    // 点击时不能先按 section 过滤再取序号，否则第 2 个同名任务会被误判「未找到」。
    const reading = makeTask({
      l1_title: 'Quiz',
      section: 'Reading',
      _unit_id: 'u1',
      _name_occurrence: 1,
    });
    await expect(
      openCatalogTask(reading, {
        doc,
        win,
        logger,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('opened');
    expect(clicks).toEqual([1]);

    // 章节名与扫描结果不一致时安全跳过，绝不误点别章节的同名任务
    const { messages, logger: warnLogger } = makeLogger();
    const tampered = makeTask({
      l1_title: 'Quiz',
      section: 'Listening',
      _unit_id: 'u1',
      _name_occurrence: 1,
    });
    await expect(
      openCatalogTask(tampered, {
        doc,
        win,
        logger: warnLogger,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('skipped');
    expect(clicks).toEqual([1]);
    expect(
      messages.some((message) => message.includes('任务所在章节与扫描结果不一致')),
    ).toBe(true);
  });

  it('rewrites <a target="_blank"> task links to the same tab (P1)', async () => {
    const { win, doc } = createWindow(`
      <div class="taskItemInnerLayout">
        <a id="link" target="_blank" href="https://ucontent.unipus.cn/pc.html#t1">
          <span class="taskTypeName">Quiz</span>
          <span class="taskPassStateTip">未开始</span>
        </a>
      </div>
    `);
    const anchor = doc.getElementById('link')!;
    let clicks = 0;
    anchor.addEventListener('click', (event) => {
      clicks += 1;
      // SPA 自己接管跳转，避免 JSDOM 真实导航
      event.preventDefault();
    });
    expect(anchor.getAttribute('target')).toBe('_blank');
    const task = makeTask({ l1_title: 'Quiz' });
    await expect(
      openCatalogTask(task, {
        doc,
        win,
        verifyOpenMs: 0,
        sleepFn: async () => {},
      }),
    ).resolves.toBe('opened');
    expect(clicks).toBeGreaterThanOrEqual(1);
    // 点击前已改成同标签页，浏览器不再新开孤儿标签页
    expect(anchor.getAttribute('target')).toBe('_self');
  });
});

// --------------------------------------------------------------------------- //
// courseCatalog · round-5 regressions
// --------------------------------------------------------------------------- //

describe('courseCatalog round-5 regressions', () => {
  it('re-resolves unit tabs replaced by the SPA mid-scan (P1-1)', async () => {
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer" id="units">
        <div id="id-unit-1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
        <div id="id-unit-2-tab" class="tab" aria-selected="false"><span class="unitName">Unit 2</span></div>
      </div>
      <div class="unitTitle">Unit 1</div>
      <div id="tasks"></div>
    `);
    const container = doc.getElementById('units')!;
    const tasksHost = doc.getElementById('tasks')!;

    const renderTasks = (unit: string): void => {
      tasksHost.innerHTML = `
        <div class="taskItemInnerLayout">
          <span class="taskTypeName">${unit} Reading</span>
          <span class="taskPassStateTip">未开始</span>
        </div>`;
    };
    renderTasks('Unit 1');

    const selectTab = (tab: HTMLElement, unit: string): void => {
      for (const other of container.children) {
        other.setAttribute('aria-selected', other === tab ? 'true' : 'false');
      }
      renderTasks(unit);
    };

    /** 新渲染出来的 Unit 2 节点（点击后切到 Unit 2）。 */
    const bindUnit2 = (tab: HTMLElement): void => {
      tab.addEventListener('click', () => selectTab(tab, 'Unit 2'));
    };

    const unit1 = doc.getElementById('id-unit-1-tab') as HTMLElement;
    const unit2 = doc.getElementById('id-unit-2-tab') as HTMLElement;
    bindUnit2(unit2);
    const removedUnit2 = unit2;
    let replaced = false;
    unit1.addEventListener('click', () => {
      selectTab(unit1, 'Unit 1');
      if (replaced) return;
      replaced = true;
      // 模拟 React 重渲染：原 Unit 2 节点被整体替换 → isConnected === false
      const fresh = doc.createElement('div');
      fresh.id = 'id-unit-2-tab';
      fresh.className = 'tab';
      fresh.setAttribute('aria-selected', 'false');
      fresh.innerHTML = '<span class="unitName">Unit 2</span>';
      bindUnit2(fresh);
      removedUnit2.replaceWith(fresh);
    });

    const { logger, messages } = makeLogger();
    const tasks = await scanCourseDirectory({
      doc,
      win,
      logger,
      enrich: false,
      selectUnitOptions: { timeoutMs: 400 },
    });

    expect(removedUnit2.isConnected).toBe(false);
    expect(tasks.map((task) => task.l1_title)).toEqual([
      'Unit 1 Reading',
      'Unit 2 Reading',
    ]);
    expect(tasks.map((task) => task._unit_idx)).toEqual([0, 1]);
    expect(tasks.map((task) => task._unit_id)).toEqual(['unit-1', 'unit-2']);
    expect(messages.some((message) => message.includes('课程目录页，找到 2 个 Unit'))).toBe(true);
    expect(
      messages.some((message) => message.includes('单元 Unit 2 未确认加载完成')),
    ).toBe(false);
  });

  it('warns about units whose grading records failed to load (P2-1)', async () => {
    const { win, doc } = createWindow(`
      <div class="unitTabScrollContainer">
        <div id="id-unit-1-tab" class="tab" aria-selected="true"><span class="unitName">Unit 1</span></div>
      </div>
      <div class="unitTitle">Unit 1</div>
      <div class="taskItemInnerLayout">
        <span class="taskTypeName">Reading Task</span>
        <span class="taskPassStateTip">未开始</span>
      </div>
    `);
    const tasks = readVisibleTasks(doc, win).map((task) => makeTask({ l1_title: task.name }));
    tasks[0]._unit_id = 'unit-1';
    const { logger, messages } = makeLogger();

    await enrichTaskGrading(tasks, {
      doc,
      win,
      logger,
      fetchGradingFn: async () => ({ units: [], failed: 2 }),
    });

    expect(
      messages.some((message) =>
        message.includes('2 个单元的学习记录读取失败，相关任务标记为计分未知'),
      ),
    ).toBe(true);
    expect(tasks[0].display).toContain('计分未知');
  });

  it('recognizes, scans, and opens tasks on u.unipus.cn legacy #menuBox courseCatalog', async () => {
    const { doc, win } = createWindow(
      `
      <div id="menuBox" class="menupage--menupageBox-1aCpO student-menu-ucontent">
        <ul>
          <li class="unit"><span class="name">Unit 1 Traces of the past</span></li>
          <li class="section firstSection"><span class="name">Listening to the world</span></li>
          <li class="group courseware">
            <div class="requiredStyle"><i class="icon-bixiu"></i></div>
            <div><span class="catalogIcon"><i class="icon-yiwancheng- passIcon"></i></span><span class="name"><a href="javascript:void(0)" title="1-2 Sharing">1-2 Sharing</a></span></div>
          </li>
          <li class="group courseware">
            <div class="requiredStyle"><i class="icon-bixiu"></i></div>
            <div><span class="catalogIcon"><i class="icon-todo passIcon"></i></span><span class="name"><a href="javascript:void(0)" title="1-4 Viewing">1-4 Viewing</a></span></div>
          </li>
        </ul>
      </div>
      `,
      'https://u.unipus.cn/user/student/mycourse/courseCatalog?courseId=1202',
    );
    expect(classifyPage(win.location.href, doc)).toBe('ucloud_directory');

    const tasks = await scanCourseDirectory({
      doc,
      win,
      route: win.location.href,
      enrich: false,
    });
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({
      l1_title: '1-2 Sharing',
      unit_label: 'Unit 1',
      section: 'Listening to the world',
      is_compulsory: true,
      status: 'done',
      status_text: '已完成',
      _unit_idx: 0,
    });
    expect(tasks[1]).toMatchObject({
      l1_title: '1-4 Viewing',
      status: 'todo',
      status_text: '未开始',
    });

    const targetLi = doc.querySelectorAll('li.group.courseware')[1] as HTMLElement;
    let opened = false;
    targetLi.addEventListener('click', () => {
      opened = true;
      win.open('https://ucontent.unipus.cn/_pc_default/pc.html?cid=1#/courseware/u1', '_blank');
    });
    const res = await openCatalogTask(tasks[1], {
      doc,
      win,
      waitForUnitsMs: 50,
      waitForTasksMs: 50,
      verifyOpenMs: 100,
    });
    expect(opened).toBe(true);
    expect(res).toBe('opened');
  });

  it('deduplicates nested ul courseware items in legacy #menuBox so each task keeps one unitIdx and section', () => {
    const { win, doc } = createWindow(`
      <div id="menuBox" class="student-menu-ucontent">
        <ul class="outer-menu">
          <li class="unit">Unit 2 Travel
            <ul>
              <li class="section">Listening
                <ul class="inner-menu">
                  <li class="group courseware"><span class="catalogIcon"><i class="icon-todo"></i></span><span class="name"><a title="Task A">Task A</a></span></li>
                  <li class="group courseware"><span class="catalogIcon"><i class="icon-yiwancheng-"></i></span><span class="name"><a title="Task B">Task B</a></span></li>
                </ul>
              </li>
            </ul>
          </li>
        </ul>
      </div>
    `);
    const tasks = readVisibleTasks(doc, win);
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => t.name)).toEqual(['Task A', 'Task B']);
    expect(tasks.every((t) => t.section === 'Listening')).toBe(true);
    expect(tasks.every((t) => t.unitIdx === 1)).toBe(true);
  });
});

describe('unit study-date windows and excludeOutOfDate filtering', () => {
  it('fetches unit study windows via strategy API and falls back to course-level dates when unit dates are null', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/cmgt/course/getCourseResourceInfoById/20001373330')) {
        return {
          ok: true,
          json: async () => ({
            code: 1,
            success: true,
            value: { courseResource: { strategyId: 1463313 } },
          }),
        } as Response;
      }
      if (url.includes('/api/tla/courseStudyStrategy/detail')) {
        return {
          ok: true,
          json: async () => ({
            code: 1,
            success: true,
            value: {
              courseStudyStrategy: {
                studyStartTime: 1_700_000_000_000,
                studyEndTime: 1_900_000_000_000,
              },
              courseUnitStrategyList: [
                { unitId: 'u1', studyStartTime: 1_700_000_000_000, studyEndTime: 1_750_000_000_000 },
                { unitId: 'u2', studyStartTime: 1_850_000_000_000, studyEndTime: 1_890_000_000_000 },
                { unitId: 'u3', studyStartTime: null, studyEndTime: null },
              ],
            },
          }),
        } as Response;
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const res = await fetchUnitStudyWindows('20001373330', {
      origin: 'https://uai.unipus.cn',
      storage: null,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
    expect(res.windows.get('u1')?.study_end_time).toBe(1_750_000_000_000);
    expect(res.windows.get('u2')?.study_start_time).toBe(1_850_000_000_000);
    expect(res.windows.get('u3')?.study_end_time).toBe(1_900_000_000_000);

    const nowMs = 1_800_000_000_000;
    expect(isOutOfStudyWindow(1_700_000_000_000, 1_750_000_000_000, nowMs)).toBe(true);
    expect(isOutOfStudyWindow(1_850_000_000_000, 1_890_000_000_000, nowMs)).toBe(true);
    expect(isOutOfStudyWindow(1_700_000_000_000, 1_900_000_000_000, nowMs)).toBe(false);
    expect(isOutOfStudyWindow(null, null, nowMs)).toBe(false);

    const tasks: CatalogTask[] = [
      { l1_idx: 0, l2_idx: -1, l1_title: 'T1', l2_title: '', display: 'T1', is_l2: false, is_compulsory: true, section: '', status: 'todo', _unit_id: 'u1' },
      { l1_idx: 1, l2_idx: -1, l1_title: 'T2', l2_title: '', display: 'T2', is_l2: false, is_compulsory: true, section: '', status: 'todo', _unit_id: 'u2' },
      { l1_idx: 2, l2_idx: -1, l1_title: 'T3', l2_title: '', display: 'T3', is_l2: false, is_compulsory: true, section: '', status: 'todo', _unit_id: 'u3' },
      { l1_idx: 3, l2_idx: -1, l1_title: 'T4', l2_title: '', display: 'T4', is_l2: false, is_compulsory: true, section: '', status: 'todo', _unit_id: 'u-unknown' },
    ];
    assignTaskStudyDates(tasks, res.windows, nowMs);
    expect(tasks.map((t) => t.is_out_of_study_date)).toEqual([true, true, false, null]);
    expect(tasks.map((t) => selectableTask(t, false, true))).toEqual([false, false, true, true]);
  });

  it('SessionStore.setExcludeOutOfDate drops expired selections and blocks selecting out-of-date tasks', () => {
    resetGmMemoryForTest();
    const store = new SessionStore({ autoLoad: false });
    store.setTasks([
      { id: 't0', l1_idx: 0, l2_idx: -1, l1_title: 'Expired', l2_title: '', display: 'Expired', is_l2: false, is_compulsory: true, section: '', status: 'todo', is_scored: true, is_out_of_study_date: true },
      { id: 't1', l1_idx: 1, l2_idx: -1, l1_title: 'Active', l2_title: '', display: 'Active', is_l2: false, is_compulsory: true, section: '', status: 'todo', is_scored: true, is_out_of_study_date: false },
      { id: 't2', l1_idx: 2, l2_idx: -1, l1_title: 'Unknown', l2_title: '', display: 'Unknown', is_l2: false, is_compulsory: true, section: '', status: 'todo', is_scored: true, is_out_of_study_date: null },
    ]);
    store.selectTasks('all', ['t0', 't1', 't2']);
    expect(store.selectedIds).toEqual(['t0', 't1', 't2']);

    store.setExcludeOutOfDate(true);
    expect(store.selectedIds).toEqual(['t1', 't2']);

    store.setSelection(['t0'], true);
    expect(store.selectedIds).toEqual(['t1', 't2']);

    store.selectTasks('all', ['t0', 't1', 't2']);
    expect(store.selectedIds).toEqual(['t1', 't2']);

    store.setExcludeOutOfDate(false);
    store.selectTasks('all', ['t0', 't1', 't2']);
    expect(store.selectedIds).toEqual(['t0', 't1', 't2']);
  });

  it('enrichTaskGrading annotates out-of-date tasks in display and logs date summary', async () => {
    const logs: string[] = [];
    const tasks: CatalogTask[] = [
      { l1_idx: 0, l2_idx: -1, l1_title: 'A', l2_title: '', display: 'A', is_l2: false, is_compulsory: true, section: '', status: 'todo', _unit_id: 'u1' },
      { l1_idx: 1, l2_idx: -1, l1_title: 'B', l2_title: '', display: 'B', is_l2: false, is_compulsory: true, section: '', status: 'todo', _unit_id: 'u2' },
    ];
    await enrichTaskGrading(tasks, {
      route: 'https://uai.unipus.cn/app/cmgt/resource-detail/20001373330',
      logger: (msg) => logs.push(msg),
      nowFn: () => 1_800_000_000_000,
      fetchGradingFn: async () => ({ units: [], failed: 0 }),
      fetchStudyWindowsFn: async () => ({
        ok: true,
        windows: new Map([
          ['u1', { unit_id: 'u1', study_start_time: 1_700_000_000_000, study_end_time: 1_750_000_000_000 }],
          ['u2', { unit_id: 'u2', study_start_time: 1_700_000_000_000, study_end_time: 1_850_000_000_000 }],
        ]),
      }),
    });
    expect(tasks[0].is_out_of_study_date).toBe(true);
    expect(tasks[0].display).toContain('已截止');
    expect(tasks[1].is_out_of_study_date).toBe(false);
    expect(tasks[1].display).not.toContain('已截止');
    expect(logs.join('\n')).toContain('学习日期标记：在期内 1，超出日期 1，未知 0');
  });

  it('normalizes 10-digit second timestamps from study strategy API into milliseconds', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/api/cmgt/course/getCourseResourceInfoById/20001373330')) {
        return {
          ok: true,
          json: async () => ({
            code: 1,
            success: true,
            value: { courseResource: { strategyId: 99 } },
          }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          code: 1,
          success: true,
          value: {
            courseStudyStrategy: {},
            courseUnitStrategyList: [
              { unitId: 'u-sec', studyStartTime: 1_700_000_000, studyEndTime: '1900000000' },
            ],
          },
        }),
      } as Response;
    });
    const res = await fetchUnitStudyWindows('20001373330', {
      origin: 'https://uai.unipus.cn',
      storage: null,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
    expect(res.windows.get('u-sec')).toEqual({
      unit_id: 'u-sec',
      study_start_time: 1_700_000_000_000,
      study_end_time: 1_900_000_000_000,
    });
    expect(
      isOutOfStudyWindow(
        res.windows.get('u-sec')?.study_start_time,
        res.windows.get('u-sec')?.study_end_time,
        1_800_000_000_000,
      ),
    ).toBe(false);
  });
});
