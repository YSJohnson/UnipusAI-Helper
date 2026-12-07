# -*- coding: utf-8 -*-
"""Issue #152 回归测试：新版 OpenAI 模型（gpt-6.2-sol / gpt-5* / o1-o4）参数自适应降级。

覆盖三处接入点：
- `OpenAICompatibleClient.ask`（主作答）的 `max_tokens` / `temperature` 降级与策略记忆；
- `VideoHandler._intelligent_select_answer`（视频弹窗题）的同款降级；
- `native_ui` / `workbench_controller` 的探活降级、错误摘要与 403 地区受限识别。
"""

from __future__ import annotations

import io
import json
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import UnipusAI_Helper as helper
from unipus_helper import native_ui as ui
from unipus_helper.workbench_controller import WorkbenchController

MAX_TOKENS_FIELD_MESSAGE = (
    "Error code: 400 - {'error': {'message': \"Unsupported parameter: 'max_tokens' is not "
    "supported with this model. Use 'max_completion_tokens' instead.\", 'code': "
    "'unsupported_parameter'}}"
)
TEMPERATURE_MESSAGE = (
    "Error code: 400 - {'error': {'message': \"Unsupported value: 'temperature' does not "
    "support 0.3 with this model. Only the default (1) value is supported.\", 'code': "
    "'invalid_value'}}"
)
REGION_BLOCKED_BODY = json.dumps({
    "error": {
        "code": "unsupported_country_region_territory",
        "message": "Country, region, or territory not supported",
    }
})


def _reply(content: str, finish_reason: str = "stop"):
    return SimpleNamespace(
        choices=[SimpleNamespace(finish_reason=finish_reason, message=SimpleNamespace(content=content))],
        model="test-model",
        usage=None,
    )


def _http_error(code: int, body: str, url: str = "https://api.example.com/v1/chat/completions"):
    return urllib.error.HTTPError(url, code, "error", {}, io.BytesIO(body.encode("utf-8")))


class _FakeUrlopenResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


def _make_client(base_url: str = "https://api.example.com/v1", model: str = "gpt-6.2-sol"):
    client = object.__new__(helper.OpenAICompatibleClient)
    client.enabled = True
    client.config = SimpleNamespace(
        base_url=base_url,
        model=model,
        temperature=0.3,
        max_tokens=4096,
    )
    client.conversation_history = []
    client.material_messages = []
    client.client = MagicMock()
    return client


def _sent_kwargs(client, index: int):
    return client.client.chat.completions.create.call_args_list[index].kwargs


class MainAskerParamFallbackTests(unittest.TestCase):
    def test_unsupported_max_tokens_field_switches_and_remembers_without_halving(self):
        client = _make_client()
        client.client.chat.completions.create.side_effect = [
            Exception(MAX_TOKENS_FIELD_MESSAGE),
            _reply("A"),
            _reply("B"),
        ]

        with redirect_stdout(io.StringIO()):
            self.assertEqual(client.ask("q1"), "A")
            self.assertEqual(client.ask("q2"), "B")

        first, second, third = (_sent_kwargs(client, i) for i in range(3))
        # 字段名不支持 ≠ 预算超限：容量不能被减半
        self.assertEqual(first["max_tokens"], 32768)
        self.assertNotIn("max_completion_tokens", first)
        self.assertEqual(second["max_completion_tokens"], 32768)
        self.assertNotIn("max_tokens", second)
        self.assertEqual(third["max_completion_tokens"], 32768)
        self.assertNotIn("max_tokens", third)
        self.assertTrue(client._use_max_completion_tokens)

    def test_unsupported_temperature_is_omitted_and_remembered(self):
        client = _make_client()
        client.client.chat.completions.create.side_effect = [
            Exception(TEMPERATURE_MESSAGE),
            _reply("A"),
            _reply("B"),
        ]

        with redirect_stdout(io.StringIO()):
            self.assertEqual(client.ask("q1"), "A")
            self.assertEqual(client.ask("q2"), "B")

        first, second, third = (_sent_kwargs(client, i) for i in range(3))
        self.assertEqual(first["temperature"], 0.3)
        self.assertNotIn("temperature", second)
        self.assertEqual(second["max_tokens"], 32768)
        self.assertNotIn("temperature", third)
        self.assertTrue(client._omit_temperature)

    def test_real_budget_limit_still_halves_on_both_field_names(self):
        client = _make_client()
        client.client.chat.completions.create.side_effect = [
            Exception("Error code: 400 - max_tokens too large: max output must be <= 16384"),
            _reply("A"),
        ]
        with redirect_stdout(io.StringIO()):
            self.assertEqual(client.ask("q"), "A")
        self.assertEqual(_sent_kwargs(client, 0)["max_tokens"], 32768)
        self.assertEqual(_sent_kwargs(client, 1)["max_tokens"], 16384)

        remembered = _make_client()
        remembered._use_max_completion_tokens = True
        remembered.client.chat.completions.create.side_effect = [
            Exception("Error code: 400 - max_completion_tokens is too large, at most 8192"),
            _reply("B"),
        ]
        with redirect_stdout(io.StringIO()):
            self.assertEqual(remembered.ask("q"), "B")
        self.assertEqual(_sent_kwargs(remembered, 0)["max_completion_tokens"], 32768)
        self.assertEqual(_sent_kwargs(remembered, 1)["max_completion_tokens"], 16384)

    def test_field_downgrade_runs_at_most_once_per_request(self):
        client = _make_client()
        client.client.chat.completions.create.side_effect = Exception(MAX_TOKENS_FIELD_MESSAGE)
        with patch.object(helper.time, "sleep"), patch.object(helper, "logger", MagicMock()), \
                redirect_stdout(io.StringIO()):
            self.assertIsNone(client.ask("q", retry_count=1))
        # 首次 + 一次降级重试；不会无限重试
        self.assertEqual(client.client.chat.completions.create.call_count, 2)


class VideoPopupParamFallbackTests(unittest.TestCase):
    QUESTION = {
        "question": "What is the main solution?",
        "options": [
            {"letter": "A", "text": "Coal power"},
            {"letter": "B", "text": "Solar energy"},
        ],
    }

    def handler(self):
        handler = object.__new__(helper.VideoHandler)
        handler.config = SimpleNamespace(model="gpt-6.2-sol", temperature=0.3, max_tokens=2048)
        handler.video_transcript = "Solar energy is highlighted throughout the clip."
        handler.analyzer_client = MagicMock()
        return handler

    def test_popup_analysis_switches_max_tokens_field(self):
        handler = self.handler()
        handler.analyzer_client.chat.completions.create.side_effect = [
            Exception(MAX_TOKENS_FIELD_MESSAGE),
            _reply("Solar energy is the answer: B."),
        ]
        with redirect_stdout(io.StringIO()):
            self.assertEqual(handler._intelligent_select_answer(dict(self.QUESTION)), "B")

        first = handler.analyzer_client.chat.completions.create.call_args_list[0].kwargs
        second = handler.analyzer_client.chat.completions.create.call_args_list[1].kwargs
        self.assertIn("max_tokens", first)
        self.assertEqual(second["max_completion_tokens"], 2048)
        self.assertNotIn("max_tokens", second)
        self.assertTrue(handler._popup_use_max_completion_tokens)

    def test_popup_analysis_omits_temperature(self):
        handler = self.handler()
        handler.analyzer_client.chat.completions.create.side_effect = [
            Exception(TEMPERATURE_MESSAGE),
            _reply("Answer: B"),
        ]
        with redirect_stdout(io.StringIO()):
            self.assertEqual(handler._intelligent_select_answer(dict(self.QUESTION)), "B")

        second = handler.analyzer_client.chat.completions.create.call_args_list[1].kwargs
        self.assertNotIn("temperature", second)
        self.assertTrue(handler._popup_omit_temperature)

    def test_popup_failure_log_keeps_200_chars(self):
        handler = self.handler()
        detail = "x" * 120
        handler.analyzer_client.chat.completions.create.side_effect = Exception(f"HTTP 400: {detail}")
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(handler._intelligent_select_answer(dict(self.QUESTION)), "B")
        self.assertIn(detail, output.getvalue())


class NativeUiProbeFallbackTests(unittest.TestCase):
    def test_chat_probe_retries_with_max_completion_tokens(self):
        requests = []

        def fake_urlopen(request, timeout=None):
            requests.append(request)
            if len(requests) == 1:
                raise _http_error(400, json.dumps({"error": {"message": (
                    "Unsupported parameter: 'max_tokens' is not supported with this model."
                )}}), url=request.full_url)
            return _FakeUrlopenResponse(b"{}")

        with patch.object(urllib.request, "urlopen", fake_urlopen):
            elapsed = ui._chat_probe("https://api.example.com/v1", "sk-test", "gpt-6.2-sol")

        self.assertGreaterEqual(elapsed, 0)
        self.assertEqual(len(requests), 2)
        first = json.loads(requests[0].data.decode("utf-8"))
        second = json.loads(requests[1].data.decode("utf-8"))
        self.assertEqual(first["max_tokens"], 1)
        self.assertEqual(second["max_completion_tokens"], 16)
        self.assertNotIn("max_tokens", second)

    def test_http_error_status_does_not_mistake_param_rejection_for_missing_model(self):
        param_error = _http_error(400, json.dumps({"error": {"message": (
            "Unsupported parameter: 'max_tokens' is not supported with this model."
        )}}))
        status = ui._http_error_status(param_error)
        self.assertNotIn("模型名不存在", status)
        self.assertTrue(status.startswith("接口异常（HTTP 400）"))
        self.assertIn("Unsupported parameter", status)

        missing = _http_error(400, json.dumps({"error": {
            "code": "model_not_found", "message": "The model `x` does not exist",
        }}))
        self.assertEqual(ui._http_error_status(missing), "模型名不存在（HTTP 400）")

    def test_http_error_status_reports_region_block_and_auth(self):
        blocked = _http_error(403, REGION_BLOCKED_BODY)
        self.assertEqual(ui._http_error_status(blocked), "当前网络/代理地区不受支持（HTTP 403）")

        unauthorized = _http_error(401, "")
        self.assertEqual(ui._http_error_status(unauthorized),
                         "鉴权失败（API Key 无效或未授权 · HTTP 401）")

        wrong_url = _http_error(404, "")
        self.assertEqual(ui._http_error_status(wrong_url), "接口地址错误（HTTP 404）")

        server = _http_error(500, "")
        self.assertEqual(ui._http_error_status(server), "接口异常（HTTP 500）")

    def test_http_error_status_appends_compact_server_message(self):
        error = _http_error(500, json.dumps({"error": {"message": "  upstream   timeout "}}))
        self.assertEqual(ui._http_error_status(error), "接口异常（HTTP 500）：upstream timeout")


class WorkbenchProbeFallbackTests(unittest.TestCase):
    CONFIG = SimpleNamespace(base_url="https://api.example.com/v1", api_key="sk-test", model="gpt-6.2-sol")

    def test_api_request_retries_with_max_completion_tokens(self):
        controller = object.__new__(WorkbenchController)
        requests = []

        def fake_urlopen(request, timeout=None):
            requests.append(request)
            if len(requests) == 1:
                raise _http_error(400, json.dumps({"error": {"message": (
                    "Unsupported parameter: 'max_tokens' is not supported with this model."
                )}}), url=request.full_url)
            return _FakeUrlopenResponse(b"{}")

        with patch.object(urllib.request, "urlopen", fake_urlopen):
            elapsed_ms = controller._api_request(self.CONFIG)

        self.assertGreaterEqual(elapsed_ms, 0)
        self.assertEqual(len(requests), 2)
        self.assertEqual(json.loads(requests[0].data.decode("utf-8"))["max_tokens"], 1)
        self.assertEqual(json.loads(requests[1].data.decode("utf-8"))["max_completion_tokens"], 16)

    def test_probe_api_reports_region_block_and_server_summary(self):
        bot = SimpleNamespace(config=self.CONFIG)
        controller = WorkbenchController(bot=bot)
        self.addCleanup(controller.close)

        with patch.object(controller, "_api_request", side_effect=_http_error(403, REGION_BLOCKED_BODY)):
            controller._probe_api()
        snapshot = controller.snapshot()
        self.assertEqual(snapshot["apiStatus"], "当前网络/代理地区不受支持 · 403")
        self.assertTrue(snapshot["apiFail"])

        with patch.object(controller, "_api_request", side_effect=_http_error(
                400, json.dumps({"error": {"message": "Unsupported parameter: temperature"}}))):
            controller._probe_api()
        snapshot = controller.snapshot()
        self.assertEqual(snapshot["apiStatus"],
                         "接口异常 · 400：Unsupported parameter: temperature")
        self.assertTrue(snapshot["apiFail"])

    def test_probe_api_keeps_plain_auth_failure_message(self):
        bot = SimpleNamespace(config=self.CONFIG)
        controller = WorkbenchController(bot=bot)
        self.addCleanup(controller.close)

        with patch.object(controller, "_api_request", side_effect=_http_error(401, "")):
            controller._probe_api()
        self.assertEqual(controller.snapshot()["apiStatus"], "API Key 无效 · 401")


class SharedHelperTests(unittest.TestCase):
    def test_param_predicates_separate_field_and_budget_rejections(self):
        self.assertTrue(helper._rejects_max_tokens_field(MAX_TOKENS_FIELD_MESSAGE.lower()))
        self.assertFalse(helper._rejects_budget_value(MAX_TOKENS_FIELD_MESSAGE))
        self.assertTrue(helper._rejects_budget_value("max_tokens too large for this model"))
        self.assertTrue(helper._rejects_temperature_field(TEMPERATURE_MESSAGE.lower()))
        self.assertFalse(helper._rejects_temperature_field("temperature=0.3"))

    def test_error_summary_prefers_json_message(self):
        error = SimpleNamespace(
            body={"error": {"message": "bad   model"}},
            __str__=lambda self: "Error code: 400 - bad model",
        )
        self.assertEqual(helper._ai_error_summary(error), "bad model")
        long_body = SimpleNamespace(body={"message": "y" * 400})
        self.assertEqual(len(helper._ai_error_summary(long_body)), helper.MAX_AI_ERROR_SUMMARY)

    def test_region_blocked_text_not_triggered_by_other_403(self):
        self.assertTrue(helper._is_region_blocked_text("unsupported_country_region_territory"))
        self.assertFalse(helper._is_region_blocked_text("invalid api key"))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
