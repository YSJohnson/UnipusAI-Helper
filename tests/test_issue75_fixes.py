import contextlib
import io
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from selenium.webdriver.common.keys import Keys

import UnipusAI_Helper as m


class QuietTestCase(unittest.TestCase):
    def setUp(self):
        self._stdout = io.StringIO()
        capture = contextlib.redirect_stdout(self._stdout)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)
        sleep = patch.object(m.time, 'sleep')
        sleep.start()
        self.addCleanup(sleep.stop)


class LongTextInputTests(QuietTestCase):
    def test_ensure_focused_uses_instant_scroll_and_js_fallback(self):
        driver = MagicMock()
        element = MagicMock()
        # 1: activeElement check before click -> False
        # 2: activeElement check after click -> False (click landed elsewhere / failed)
        # 3: JS focus({preventScroll: true}) -> None
        # 4: activeElement check after JS focus -> True
        driver.execute_script.side_effect = [None, False, False, None, True]

        focused = m.WebDriverHelper.ensure_focused(driver, element, retries=2)

        self.assertTrue(focused)
        element.click.assert_called_once()
        first_scroll_js = driver.execute_script.call_args_list[0][0][0]
        self.assertIn("behavior: 'auto'", first_scroll_js)
        self.assertNotIn('smooth', first_scroll_js)
        focus_js = driver.execute_script.call_args_list[3][0][0]
        self.assertIn('.focus(', focus_js)

    def test_clear_input_verified_falls_back_to_ctrl_a_and_js_setter(self):
        driver = MagicMock()
        element = MagicMock()
        element.get_attribute.side_effect = ['stale', 'still-there', '']

        cleared = m.WebDriverHelper.clear_input_verified(driver, element)

        self.assertTrue(cleared)
        element.clear.assert_called_once()
        element.send_keys.assert_any_call(Keys.CONTROL, 'a')
        element.send_keys.assert_any_call(Keys.BACKSPACE)
        driver.execute_script.assert_called_once()
        self.assertEqual(driver.execute_script.call_args[0][2], '')

    def test_simulate_typing_uses_fast_js_for_long_text_and_keys_for_short_text(self):
        driver = MagicMock()
        element = MagicMock()
        element.get_attribute.return_value = ''
        # ensure_focused -> scroll, check(True); is_focused check after clear -> True
        driver.execute_script.side_effect = [None, True, True, None]
        long_text = 'A' * (m.WebDriverHelper.LONG_TEXT_JS_THRESHOLD + 20)

        m.WebDriverHelper.simulate_typing(driver, element, long_text)

        # Long text should not send_keys char-by-char
        element.send_keys.assert_not_called()
        js_calls = [c[0] for c in driver.execute_script.call_args_list]
        self.assertTrue(any(len(args) >= 3 and args[2] == long_text for args in js_calls))

        # Short text still types character by character
        driver2 = MagicMock()
        element2 = MagicMock()
        element2.get_attribute.return_value = ''
        driver2.execute_script.side_effect = [None, True, True, None]
        m.WebDriverHelper.simulate_typing(driver2, element2, 'hello')
        typed = ''.join(call.args[0] for call in element2.send_keys.call_args_list)
        self.assertEqual(typed, 'hello')

    def test_fill_text_avoids_smooth_scroll_and_logs_diagnostics_on_mismatch(self):
        driver = MagicMock()
        executor = m.AnswerExecutor(driver)
        inp = MagicMock()
        inp.get_attribute.side_effect = lambda name: {
            'value': 'short',
            'maxlength': '1000',
        }.get(name)

        q = m.Question(1, 'Translate', m.QuestionType.TEXT, MagicMock(), inputs=[inp])
        long_ans = ('Word ' * 40).strip()  # 199 chars

        with patch.object(m.WebDriverHelper, 'simulate_typing') as sim, \
                patch.object(m.WebDriverHelper, 'ensure_focused', return_value=True), \
                patch.object(m.WebDriverHelper, 'clear_input_verified', return_value=True), \
                patch.object(m.WebDriverHelper, 'set_value_via_js'), \
                patch.object(m.WebDriverHelper, '_is_element_focused', return_value=False):
            ok = executor._fill_text(q, long_ans)

        self.assertFalse(ok)
        sim.assert_called_once_with(driver, inp, long_ans)
        scroll_js = driver.execute_script.call_args_list[0][0][0]
        self.assertIn("behavior: 'auto'", scroll_js)
        self.assertNotIn('smooth', scroll_js)
        output = self._stdout.getvalue()
        self.assertIn('当前长度=5', output)
        self.assertIn(f'期望长度={len(long_ans)}', output)
        self.assertIn('maxlength=1000', output)
        self.assertIn('已聚焦=False', output)

    def test_input_value_matches_normalizes_crlf(self):
        inp = MagicMock()
        inp.get_attribute.return_value = 'Line 1\r\nLine 2\r\n'
        self.assertTrue(m.AnswerExecutor._input_value_matches(inp, 'Line 1\nLine 2'))


class VideoDeduplicationTests(QuietTestCase):
    def make_solver_and_handler(self, url='https://example.test/v1.mp4#t=0', element=None):
        driver = MagicMock()
        config = SimpleNamespace(api_key='', base_url='', model='', temperature=0.1, max_tokens=2048)
        stop_event = threading.Event()
        handler = m.VideoHandler(driver, config, stop_event)
        video_el = element or object()
        handler._get_video_info = MagicMock(return_value={
            'url': url,
            'duration': 120,
            'element': video_el,
        })
        handler._check_video_completed = MagicMock(return_value=False)

        solver = m.AISolver.__new__(m.AISolver)
        solver.driver = driver
        solver.config = config
        solver.stop_requested = stop_event
        solver.video_handler = handler
        solver.ai_client = object.__new__(m.OpenAICompatibleClient)
        solver.ai_client.force_reset('unit-1')
        solver._processed_video_tabs = set()
        solver._skipped_video_tabs = set()
        solver._video_transcripts = {}
        solver._has_video_on_page = MagicMock(return_value=True)
        solver._skip_transcription = MagicMock(return_value=True)
        return solver, handler, video_el

    def test_preprocess_plus_handle_plays_only_once_for_skip_and_transcribe_modes(self):
        for skip_transcription, transcript in ((True, ''), (False, 'Sample transcript.')):
            with self.subTest(skip_transcription=skip_transcription):
                solver, handler, _ = self.make_solver_and_handler()
                play_calls = []

                def fake_play(on_transcript=None):
                    play_calls.append(1)
                    handler.video_transcript = transcript
                    if on_transcript and transcript:
                        on_transcript(transcript)
                    return True

                handler._play_video_and_handle_popups = MagicMock(side_effect=fake_play)
                handler.set_active_tab('Watch|0|0')

                ok = solver._preprocess_video_if_needed('Watch', 0, 0, skip_transcription=skip_transcription)
                self.assertTrue(ok)
                self.assertEqual(len(play_calls), 1)

                # Subsequent handle() on the same tab consumes the one-shot marker without replaying
                q = m.Question(1, 'Watch', m.QuestionType.VIDEO, None)
                self.assertTrue(handler.handle(q))
                self.assertEqual(len(play_calls), 1)
                self.assertIn('跳过重复播放', self._stdout.getvalue())

                # Second handle() (e.g. redo/reset) replays because the marker was one-shot
                self.assertTrue(handler.handle(q))
                self.assertEqual(len(play_calls), 2)

    def test_cross_tab_isolation_and_accumulation_entry_clears_stale_marker(self):
        solver, handler, _ = self.make_solver_and_handler(url='https://example.test/v1.mp4')
        handler._play_video_and_handle_popups = MagicMock(return_value=True)
        handler.set_active_tab('TabA|0|0')
        self.assertTrue(solver._preprocess_video_if_needed('TabA', 0, 0, skip_transcription=True))

        # Different tab key & different video must NOT consume TabA's marker
        handler.set_active_tab('TabB|0|1')
        handler._get_video_info.return_value = {'url': 'https://example.test/v2.mp4', 'duration': 60, 'element': object()}
        q = m.Question(1, 'Watch', m.QuestionType.VIDEO, None)
        self.assertTrue(handler.handle(q))
        self.assertEqual(handler._play_video_and_handle_popups.call_count, 2)

        # Entering _process_tab_with_accumulation clears any leftover marker from a previous tab
        handler.mark_preprocessed_played(video_key='k', video_url='https://example.test/v1.mp4', tab_key='TabA|0|0')
        solver._is_publish_page = MagicMock(return_value=True)
        solver._process_current_tab_content = MagicMock(return_value=True)
        solver._process_tab_with_accumulation('TabB', 0, 1)
        self.assertIsNone(handler._preprocessed_video_marker)

    def test_blob_url_change_matches_via_video_element_or_tab_key(self):
        video_el = object()
        solver, handler, _ = self.make_solver_and_handler(url='blob:https://ucloud.unipus.cn/aaa', element=video_el)
        handler._play_video_and_handle_popups = MagicMock(return_value=True)
        handler.set_active_tab('Watch|1|0')
        self.assertTrue(solver._preprocess_video_if_needed('Watch', 1, 0, skip_transcription=True))

        # Blob URL regenerated, same element or same tab_key
        handler._get_video_info.return_value = {'url': 'blob:https://ucloud.unipus.cn/bbb', 'duration': 90, 'element': object()}
        q = m.Question(1, 'Watch', m.QuestionType.VIDEO, None)
        self.assertTrue(handler.handle(q))
        handler._play_video_and_handle_popups.assert_called_once()

    def test_object_new_video_handler_handle_is_safe(self):
        handler = object.__new__(m.VideoHandler)
        handler._check_video_completed = MagicMock(return_value=False)
        handler._play_video_and_handle_popups = MagicMock(return_value=True)
        self.assertTrue(handler.handle(m.Question(1, 'Watch', m.QuestionType.VIDEO, None)))
        handler._play_video_and_handle_popups.assert_called_once()


if __name__ == '__main__':
    unittest.main()
