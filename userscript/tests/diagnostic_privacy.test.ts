// 诊断转储清理与日志隐私回归（纯离线，不访问网络/凭据/旧日志）。
// @ts-expect-error jsdom 不附带 TypeScript 声明
import { JSDOM } from 'jsdom';

import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { QuestionType } from '../src/types/models';

import { setGmAdapterForTest, type GmAdapter } from '../src/core/gm';

import { PublishAnswerExecutor } from '../src/solvers/v3Executor';

import type { PublishQuestion, PublishGroupRef } from '../src/solvers/v3Parser';



function makeGmSpy(win: Window & typeof globalThis) {
  const historyValue = { historical: { keep: true } };
  const store = new Map<string, unknown>([['unipus.diag.dump.v1', historyValue]]);
  const calls = { get: [] as string[], set: [] as string[], del: [] as string[] };
  const adapter: GmAdapter = {
    getValue<T>(key: string, fallback: T): T {
      calls.get.push(key);
      return (store.has(key) ? store.get(key) : fallback) as T;
    },
    setValue(key: string, value: unknown) {
      calls.set.push(key);
      store.set(key, value);
    },
    deleteValue(key: string) {
      calls.del.push(key);
      store.delete(key);
    },
    listValues: () => [...store.keys()],
    registerMenuCommand: () => undefined,
    request: () => undefined,
    pageWindow: () => win,
  };
  return { adapter, calls, store, historyValue };
}

function makeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += Math.max(0, ms);
      await Promise.resolve();
    },
  };
}

function expectNoDiagKey(calls: { get: string[]; set: string[]; del: string[] }) {
  expect(calls.get).not.toContain('unipus.diag.dump.v1');
  expect(calls.set).not.toContain('unipus.diag.dump.v1');
  expect(calls.del).not.toContain('unipus.diag.dump.v1');
}

afterEach(() => {
  setGmAdapterForTest(null);
});

describe('诊断转储与隐私日志（D 范围）', () => {
it('三个目标源码文件不再引用 unipus.diag.dump.v1 或 saveV3Diag', () => {
    for (const rel of [
      'src/solvers/v3Executor.ts',
      'src/solvers/orchestrator.ts',
      'src/api/speechApi.ts',
    ]) {
      const text = readFileSync(`${process.cwd()}/${rel}`, 'utf8');
      expect(text.includes('unipus.diag.dump.v1')).toBe(false);
      expect(text.includes('saveV3Diag')).toBe(false);
    }
  });

it('v3 无样音无朗读稿失败不再写 noscript 诊断转储', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div data-ipublish-question-group-type="oral_sentence_scoop_group" id="g-rec">
        <div class="i-record-count-down_title-wrapper">准备时长 00:00</div>
        <div data-question-id="qr" id="rnode">
          <div class="editor-content"></div>
          <button class="i-record_record-wave-wrapper"></button>
        </div>
      </div></body></html>`, { url: 'https://ipub.unipus.cn/course' });
    const win = dom.window as unknown as Window & typeof globalThis;
    const doc = win.document;
    const gm = makeGmSpy(win);
    setGmAdapterForTest(gm.adapter);

    const groupEl = doc.getElementById('g-rec')!;
    const node = doc.getElementById('rnode')!;
    const question: PublishQuestion = {
      number: 1,
      text: '',
      q_type: QuestionType.RECORD,
      element: node,
      record_items: [{ url: '', text: '' }],
      blank_count: 1,
      speaking_intent: 'read',
      group_kind: 'record',
      group_type: 'oral_sentence_scoop_group',
    };
    const groupRef: PublishGroupRef = { element: groupEl, type: 'oral_sentence_scoop_group', kind: 'record', visible: true };
    const clock = makeClock();
    const exec = new PublishAnswerExecutor({
      win,
      doc,
      now: clock.now,
      sleepFn: clock.sleep,
      samplePlaySeconds: 0,
      synthesizer: { synthesize: async () => null },
    });

    const ok = await exec.executeGroup(groupRef, [question], ['']);

    expect(ok).toBe(false);
    expectNoDiagKey(gm.calls);
    expect(gm.store.get('unipus.diag.dump.v1')).toEqual(gm.historyValue);
  });
});
