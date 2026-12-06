"""阅读器锚点缺失重开逻辑的离线单测（mock driver，不启动浏览器）。"""

import contextlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import UnipusAI_Helper as helper
from UnipusAI_Helper import AISolver, BACKGROUND_GUARD_JS, RECORD_MIC_BOOTSTRAP_JS


ANCHOR_ERROR = '找不到当前任务正文锚点: anchor-a'
OTHER_ANCHOR_ERROR = '当前任务锚点不是可识别的章节标题或题块'
TASK_URL = 'https://ucontent.unipus.cn/publishpc_default/course-v3:task#anchor-a'
TASK_NAME = 'Unit 1 标题'


class FakeClock:
    def __init__(self, start=1000.0):
        self.now = start

    def monotonic(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds

    def time_module(self):
        return SimpleNamespace(monotonic=self.monotonic)


class FakeStopEvent:
    def __init__(self, clock, stop_at=None):
        self.clock = clock
        self.stop_at = stop_at

    def wait(self, seconds):
        self.clock.advance(seconds)
        return self.stop_at is not None and self.clock.now >= self.stop_at


class DummyFrame:
    def get_attribute(self, name):
        return TASK_URL


class DummyContext:
    entered = True

    def __init__(self, driver):
        self.driver = driver

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ScopeStub:
    def __init__(self, clock, errors, reopen_result=True):
        self.clock = clock
        self.ANCHOR_MISSING_REASONS = AISolver.ANCHOR_MISSING_REASONS
        self.stop_requested = FakeStopEvent(clock)
        self.publish_parser = SimpleNamespace(collect_groups=lambda: [])
        self.driver = object()
        self.errors = list(errors)
        self.reopen_calls = 0
        self.reopen_times = []
        self.reopen_result = reopen_result

    def _should_stop(self):
        return False

    def _publish_current_url(self):
        return TASK_URL

    def _publish_open_task_in_new_tab(self):
        self.reopen_calls += 1
        self.reopen_times.append(self.clock.now)
        return self.reopen_result

    def next_error(self):
        if len(self.errors) > 1:
            return self.errors.pop(0)
        return self.errors[0] if self.errors else '未能进入内容 iframe'


def run_prepare_scope(stub, task_name, timeout=45.0, capture=None):
    def capture_anchor(driver, anchor=''):
        if capture is not None:
            return capture(driver, anchor)
        raise ValueError(stub.next_error())

    def capture_visible(driver):
        raise ValueError(stub.next_error())

    with contextlib.redirect_stdout(io.StringIO()), \
            patch.object(helper, 'time', stub.clock.time_module()), \
            patch.object(helper.PublishPlayer, 'find_frame', return_value=DummyFrame()), \
            patch.object(helper, 'PublishFrameContext', DummyContext), \
            patch.object(helper.PublishTaskScope, 'capture', staticmethod(capture_anchor)), \
            patch.object(helper.PublishTaskScope, 'capture_visible', staticmethod(capture_visible)):
        return AISolver._publish_prepare_scope(stub, task_name, timeout)


class PrepareScopeRetryTests(unittest.TestCase):
    def test_anchor_missing_under_15_seconds_does_not_reopen(self):
        clock = FakeClock()
        # 连续缺失约 12 秒后转为非锚点错误，未到 15 秒阈值不应重开
        errors = [ANCHOR_ERROR] * 40 + [OTHER_ANCHOR_ERROR] * 100
        stub = ScopeStub(clock, errors)
        self.assertFalse(run_prepare_scope(stub, TASK_NAME))
        self.assertEqual(stub.reopen_calls, 0)

    def test_sustained_anchor_missing_reopens_once_after_15_seconds(self):
        clock = FakeClock()
        stub = ScopeStub(clock, [ANCHOR_ERROR])
        self.assertFalse(run_prepare_scope(stub, TASK_NAME, timeout=200.0))
        # 达到 15 秒时只重开一次；重开后继续缺失 180 多秒也不再重开
        self.assertEqual(stub.reopen_calls, 1)
        self.assertGreaterEqual(stub.reopen_times[0] - 1000.0, 15.0)

    def test_non_anchor_error_resets_anchor_missing_timer(self):
        clock = FakeClock()
        # 每段连续缺失约 12 秒（<15 秒），中间夹一次非锚点错误，累计超过 15 秒也不应重开
        segment = [ANCHOR_ERROR] * 40 + [OTHER_ANCHOR_ERROR]
        stub = ScopeStub(clock, segment * 4)
        self.assertFalse(run_prepare_scope(stub, TASK_NAME, timeout=60.0))
        self.assertEqual(stub.reopen_calls, 0)

    def test_quick_current_page_never_reopens(self):
        clock = FakeClock()
        # 用真正会触发锚点重试的文案，确保测到的是 quick_current_page_ 守卫而不是确定性错误
        stub = ScopeStub(clock, [ANCHOR_ERROR])
        self.assertFalse(run_prepare_scope(stub, 'quick_current_page_1', timeout=200.0))
        self.assertEqual(stub.reopen_calls, 0)

    def test_deterministic_anchor_errors_never_reopen(self):
        for reason in ('没有当前任务锚点', '新版任务没有明确的正文锚点'):
            with self.subTest(reason=reason):
                clock = FakeClock()
                stub = ScopeStub(clock, [reason])
                self.assertFalse(run_prepare_scope(stub, TASK_NAME, timeout=200.0))
                self.assertEqual(stub.reopen_calls, 0)

    def test_reopen_recovers_and_captures_scope(self):
        clock = FakeClock()
        stub = ScopeStub(clock, [ANCHOR_ERROR])
        captured = helper.PublishTaskScope(
            document_url=TASK_URL.split('#')[0],
            start_anchor='anchor-a',
            end_anchor='',
            title=TASK_NAME,
        )

        def capture(driver, anchor=''):
            if stub.reopen_calls == 0:
                raise ValueError(ANCHOR_ERROR)
            return captured

        self.assertTrue(run_prepare_scope(stub, TASK_NAME, timeout=200.0, capture=capture))
        self.assertEqual(stub.reopen_calls, 1)
        self.assertIs(stub._publish_scope, captured)
        self.assertEqual(stub._publish_scope_url, TASK_URL)
        # 捕获到的范围可正常用于后续选择（不抛错）
        select_driver = SimpleNamespace(execute_script=lambda script, *args: [True])
        groups = [{'element': object()}]
        self.assertEqual(captured.select(select_driver, groups), groups)

    def test_empty_task_name_never_reopens(self):
        clock = FakeClock()
        stub = ScopeStub(clock, [ANCHOR_ERROR])
        self.assertFalse(run_prepare_scope(stub, ''))
        self.assertEqual(stub.reopen_calls, 0)

    def test_non_whitelisted_anchor_error_does_not_reopen(self):
        clock = FakeClock()
        stub = ScopeStub(clock, [OTHER_ANCHOR_ERROR])
        self.assertFalse(run_prepare_scope(stub, TASK_NAME))
        self.assertEqual(stub.reopen_calls, 0)

    def test_all_whitelisted_anchor_errors_trigger_reopen(self):
        for marker in AISolver.ANCHOR_MISSING_REASONS:
            with self.subTest(marker=marker):
                clock = FakeClock()
                stub = ScopeStub(clock, [f'{marker}: anchor-a'])
                self.assertFalse(run_prepare_scope(stub, TASK_NAME))
                self.assertEqual(stub.reopen_calls, 1)

    def test_not_retried_when_reopen_fails(self):
        clock = FakeClock()
        stub = ScopeStub(clock, [ANCHOR_ERROR], reopen_result=False)
        self.assertFalse(run_prepare_scope(stub, TASK_NAME))
        self.assertEqual(stub.reopen_calls, 1)


class FakeSwitchTo:
    def __init__(self, driver):
        self.driver = driver

    def default_content(self):
        pass

    def new_window(self, kind):
        self.driver.events.append('new_window')
        self.driver.current = 'new'
        self.driver.handles.append('new')

    def window(self, handle):
        if handle not in self.driver.handles:
            raise RuntimeError(f'no such window: {handle}')
        self.driver.current = handle


class FakeDriver:
    def __init__(self, url=TASK_URL, fail_get=False):
        self.current = 'old'
        self.handles = ['old']
        self.urls = {'old': url}
        self.fail_get = fail_get
        self.closed = []
        self.cdp = []
        self.events = []
        self.switch_to = FakeSwitchTo(self)

    @property
    def current_url(self):
        return self.urls.get(self.current, '')

    @property
    def current_window_handle(self):
        return self.current

    def get(self, url):
        self.events.append('get')
        if self.fail_get:
            raise RuntimeError('net::ERR_ABORTED')
        self.urls['new'] = url

    def execute_script(self, script, *args):
        return None

    def execute_cdp_cmd(self, command, params):
        self.events.append(('cdp', command))
        self.cdp.append((command, params))
        return {}

    def close(self):
        self.events.append(('close', self.current))
        self.closed.append(self.current)
        if self.current in self.handles:
            self.handles.remove(self.current)


class OpenTaskInNewTabTests(unittest.TestCase):
    def make_solver(self, driver):
        solver = AISolver.__new__(AISolver)
        solver.driver = driver
        solver.dismiss_calls = 0

        def dismiss():
            solver.dismiss_calls += 1
            return True

        solver.publish_executor = SimpleNamespace(dismiss_rules_popup=dismiss)
        return solver

    def test_reopen_rearms_scripts_before_get_and_closes_old_tab(self):
        driver = FakeDriver()
        solver = self.make_solver(driver)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertTrue(AISolver._publish_open_task_in_new_tab(solver))
        self.assertEqual(driver.current, 'new')
        self.assertEqual(driver.closed, ['old'])
        self.assertEqual(driver.urls['new'], TASK_URL)

        commands = [command for command, _ in driver.cdp]
        self.assertIn('Emulation.setFocusEmulationEnabled', commands)
        self.assertIn('Page.setWebLifecycleState', commands)
        sources = [params['source'] for command, params in driver.cdp
                   if command == 'Page.addScriptToEvaluateOnNewDocument']
        self.assertIn(RECORD_MIC_BOOTSTRAP_JS, sources)
        self.assertIn(BACKGROUND_GUARD_JS, sources)
        self.assertEqual(solver.dismiss_calls, 1)

        # 脚本重新注入必须早于 driver.get，旧标签页在加载成功后才关闭
        rearm_index = driver.events.index(('cdp', 'Page.addScriptToEvaluateOnNewDocument'))
        get_index = driver.events.index('get')
        self.assertLess(rearm_index, get_index)
        self.assertGreater(driver.events.index(('close', 'old')), get_index)

    def test_failed_get_closes_blank_tab_and_restores_old_tab(self):
        driver = FakeDriver(fail_get=True)
        solver = self.make_solver(driver)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(AISolver._publish_open_task_in_new_tab(solver))
        self.assertEqual(driver.current, 'old')
        self.assertIn('new', driver.closed)
        self.assertNotIn('old', driver.closed)
        self.assertIn('old', driver.handles)
        self.assertNotIn('new', driver.handles)
        self.assertEqual(solver.dismiss_calls, 0)

    def test_invalid_url_does_not_open_tab(self):
        driver = FakeDriver(url='chrome://newtab')
        solver = self.make_solver(driver)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(AISolver._publish_open_task_in_new_tab(solver))
        self.assertEqual(driver.handles, ['old'])
        self.assertEqual(driver.closed, [])
        self.assertEqual(driver.cdp, [])


if __name__ == '__main__':
    unittest.main()
