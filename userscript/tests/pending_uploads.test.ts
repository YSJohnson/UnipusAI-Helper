// @ts-expect-error jsdom 不附带 TypeScript 声明（项目约束：零新增依赖）
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  getGmAdapter,
  resetGmMemoryForTest,
  setGmAdapterForTest,
  type GmAdapter,
} from '../src/core/gm';
import {
  PENDING_UPLOADS_MAX_ENTRIES,
  PENDING_UPLOADS_STORAGE_KEY,
  PendingUploadStore,
  mergePendingUploads,
  pendingKey,
  resetDefaultPendingUploadStoreForTest,
} from '../src/core/pendingUploads';
import { AppRunner } from '../src/engine/runner';
import { SessionStore } from '../src/engine/sessionStore';
import { PANEL_HOST_ID, WorkbenchUI } from '../src/ui/workbench';
import type { CatalogTask } from '../src/types/models';

function createWindow(): { win: Window & typeof globalThis; doc: Document } {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://ucloud.unipus.cn/app/cmgt/resource-detail/20000980824',
  });
  const win = dom.window as unknown as Window & typeof globalThis;
  return { win, doc: win.document };
}

function makeTask(partial: Partial<CatalogTask> = {}): CatalogTask {
  return {
    id: 'task-0',
    l1_idx: 0,
    l2_idx: -1,
    l1_title: 'Task',
    l2_title: '',
    display: 'Task',
    is_l2: false,
    is_compulsory: true,
    section: 'Section',
    status: 'todo',
    _resource_id: '20000980824',
    _unit_id: 'unit-1',
    _section_title: 'Section',
    _name_occurrence: 0,
    ...partial,
  };
}

describe('待上传任务清单持久化', () => {
  beforeEach(() => {
    setGmAdapterForTest(null);
    resetGmMemoryForTest();
    resetDefaultPendingUploadStoreForTest();
  });

  it('按 resource|unit|section|title|occurrence 生成规范化键', () => {
    const key = pendingKey({
      _resource_id: ' 20000980824 ',
      _unit_id: 'Unit A',
      _section_title: ' Section   One ',
      l1_title: 'Task  Title',
      _name_occurrence: 2,
    });
    expect(key).toBe('20000980824|unit a|section one|task title|2');
    expect(pendingKey({ _directory_url: 'https://x/app/cmgt/resource-detail/42', l1_title: 'T' }))
      .toBe('42|||t|0');
    expect(pendingKey({ l1_title: 'no resource' })).toBe('');
  });

  it('mark / get / remove 并保留首次发现时间', () => {
    let clock = 1000;
    const store = new PendingUploadStore({ now: () => clock });
    const task = makeTask();
    const first = store.mark(task, ['另有 1 个题组未完成']);
    expect(first).toMatchObject({
      resource: '20000980824',
      unit_id: 'unit-1',
      section: 'Section',
      title: 'Task',
      occurrence: 0,
      notes: ['另有 1 个题组未完成'],
      first_seen: 1000,
      last_seen: 1000,
    });
    clock = 2000;
    const second = store.mark(task, '新原因');
    expect(second?.first_seen).toBe(1000);
    expect(second?.last_seen).toBe(2000);
    expect(store.get(pendingKey(task))?.notes).toEqual(['新原因']);
    expect(store.remove(task)).toBe(true);
    expect(store.get(pendingKey(task))).toBeNull();
  });

  it('30 天过期并按最近时间裁剪到 200 条', () => {
    let clock = 1_000_000;
    const store = new PendingUploadStore({ now: () => clock });
    store.mark(makeTask(), null, clock);
    clock += 30 * 24 * 3600 + 1;
    expect(store.get(pendingKey(makeTask()), clock)).toBeNull();
    expect(Object.keys(store.entries(clock))).toHaveLength(0);

    const capped = new PendingUploadStore({ now: () => clock });
    for (let index = 0; index < PENDING_UPLOADS_MAX_ENTRIES + 5; index += 1) {
      capped.mark(
        makeTask({ _name_occurrence: index, l1_title: `Task ${index}` }),
        null,
        clock + index,
      );
    }
    const entries = capped.entries(clock + 1000);
    expect(Object.keys(entries)).toHaveLength(PENDING_UPLOADS_MAX_ENTRIES);
    expect(entries[pendingKey(makeTask({ l1_title: 'Task 0', _name_occurrence: 0 }))]).toBeUndefined();
    expect(entries[pendingKey(makeTask({ l1_title: 'Task 204', _name_occurrence: 204 }))]).toBeDefined();
  });

  it('整份清单一次写入单个 GM 键（原子替换）', () => {
    const writes: Array<{ key: string; value: unknown }> = [];
    const memory = new Map<string, unknown>();
    const adapter: GmAdapter = {
      getValue<T>(key: string, fallback: T): T {
        return (memory.has(key) ? memory.get(key) : fallback) as T;
      },
      setValue(key: string, value: unknown): void {
        writes.push({ key, value });
        memory.set(key, value);
      },
      deleteValue(key: string): void {
        memory.delete(key);
      },
      listValues(): string[] {
        return [...memory.keys()];
      },
      registerMenuCommand(): unknown {
        return null;
      },
      request(): undefined {
        return undefined;
      },
      pageWindow(): (Window & typeof globalThis) | null {
        return null;
      },
    };
    setGmAdapterForTest(adapter);
    const store = new PendingUploadStore({ now: () => 5000 });
    store.mark(makeTask(), ['需要手动上传']);
    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe(PENDING_UPLOADS_STORAGE_KEY);
    expect(writes[0].value).toMatchObject({
      version: 1,
      entries: {
        [pendingKey(makeTask())]: { notes: ['需要手动上传'] },
      },
    });
    expect(getGmAdapter()).toBe(adapter);
  });

  it('扫描后合并：平台已完成清缓存，未完成命中标待上传（缓存）', () => {
    let clock = 1000;
    const store = new PendingUploadStore({ now: () => clock });
    const doneTask = makeTask({ id: 'done', status: 'done', l1_title: 'Done' });
    const pendingTask = makeTask({ id: 'pending', status: 'todo', l1_title: 'Pending' });
    store.mark(doneTask, null, clock);
    store.mark(pendingTask, ['其他原因'], clock);

    const tasks = [
      doneTask,
      pendingTask,
      makeTask({ id: 'other', status: 'todo', l1_title: 'Other' }),
    ];
    const result = mergePendingUploads(tasks, store, clock);
    expect(result).toEqual({ hit: 1, removed: 1 });
    expect(store.get(pendingKey(doneTask), clock)).toBeNull();
    expect(pendingTask).toMatchObject({
      status: 'needs_upload',
      status_text: '待上传（缓存）',
      skip_reason: 'upload',
      upload_cached: true,
      _platform_status: 'todo',
      upload_notes: ['其他原因'],
    });
    expect(tasks[2].status).toBe('todo');
  });

  it('会话状态：待上传取消勾选、计入已完成、可清除恢复原状态', () => {
    const session = new SessionStore({ autoLoad: false });
    session.setTasks([
      makeTask({
        id: 'task-0',
        status: 'needs_upload',
        status_text: '待上传（缓存）',
        skip_reason: 'upload',
        upload_cached: true,
        _platform_status: 'todo',
        upload_notes: ['原因'],
      }),
      makeTask({ id: 'task-1', status: 'todo' }),
    ]);
    session.setSelection(['task-0', 'task-1'], true);
    session.markTaskNeedsUpload('task-1', ['另有 1 个题组未完成']);
    const state = session.state;
    expect(state.selectedIds).toEqual(['task-0']);
    expect(state.completedCount).toBe(1);
    expect(state.tasks[1]).toMatchObject({
      status: 'needs_upload',
      status_text: '待上传',
      skip_reason: 'upload',
      upload_notes: ['另有 1 个题组未完成'],
    });

    session.restorePendingUploadMarks();
    expect(session.state.tasks[0]).toMatchObject({ status: 'todo', status_text: '' });
    expect(session.state.tasks[0].upload_cached).toBeUndefined();
    expect(session.state.tasks[1]).toMatchObject({ status: 'unknown', status_text: '待确认' });
    expect(session.state.tasks[1].skip_reason).toBe('');
  });

  it('工作台展示折叠摘要、可展开明细并一键清除', async () => {
    const { win, doc } = createWindow();
    const now = Math.floor(Date.now() / 1000);
    const store = new PendingUploadStore({ now: () => now });
    store.mark(makeTask({ l1_title: 'Task' }), ['其他原因'], now);
    // 让默认 store 读取同一份 GM 数据
    resetDefaultPendingUploadStoreForTest();
    const runner = new AppRunner({
      win,
      doc,
      scanFn: async () => [makeTask({ l1_title: 'Task' })],
    });
    const scanned = await runner.scan();
    expect(scanned.ok).toBe(true);
    expect(runner.snapshot().tasks[0]).toMatchObject({
      status: 'needs_upload',
      status_text: '待上传（缓存）',
    });

    const ui = new WorkbenchUI({ runner, win, doc });
    const shadow = doc.getElementById(PANEL_HOST_ID)!.shadowRoot!;
    const summary = shadow.querySelector<HTMLElement>('[data-role="upload-summary"]')!;
    expect(summary.hidden).toBe(false);
    expect(shadow.querySelector('[data-role="upload-summary-count"]')?.textContent).toContain(
      '1 个任务',
    );
    const details = shadow.querySelector<HTMLElement>('[data-role="upload-summary-details"]')!;
    expect(details.hidden).toBe(true);

    shadow.querySelector<HTMLButtonElement>('[data-action="toggle-upload-summary"]')!.click();
    expect(details.hidden).toBe(false);
    expect(details.textContent).toContain('Task');
    expect(details.textContent).toContain('其他原因');

    shadow.querySelector<HTMLButtonElement>('[data-action="clear-pending-uploads"]')!.click();
    expect(runner.snapshot().tasks[0].status).toBe('todo');
    expect(shadow.querySelector<HTMLElement>('[data-role="upload-summary"]')!.hidden).toBe(true);

    ui.destroy();
    runner.dispose();
  });
});
