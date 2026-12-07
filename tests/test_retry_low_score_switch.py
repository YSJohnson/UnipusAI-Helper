# -*- coding: utf-8 -*-
"""低分重做开关（retry_low_score）离线单测。

覆盖：
- Config.from_json 对 retry_low_score 的布尔兼容解析（JSON 布尔 / "False"/"off" 字符串）
- config.example.json 示例配置合法
- 开关缺省与门控取值逻辑（缺失配置时默认允许重做）
"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import UnipusAI_Helper as m  # noqa: E402


def _write_config(data: dict) -> str:
    fd, path = tempfile.mkstemp(suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
    return path


class RetryLowScoreConfigTests(unittest.TestCase):
    """retry_low_score 配置解析。"""

    def _parse(self, retry_value):
        data = {}
        if retry_value is not None:
            data["retry_low_score"] = retry_value
        path = _write_config(data)
        try:
            return m.Config.from_json(path)
        finally:
            os.unlink(path)

    def test_default_is_true(self):
        """未配置时默认开启（保持上游既有行为）。"""
        self.assertTrue(self._parse(None).retry_low_score)

    def test_json_boolean(self):
        self.assertTrue(self._parse(True).retry_low_score)
        self.assertFalse(self._parse(False).retry_low_score)

    def test_string_variants(self):
        """字符串布尔不得被 bool("False") 误读为 True。"""
        self.assertFalse(self._parse("False").retry_low_score)
        self.assertFalse(self._parse("false").retry_low_score)
        self.assertFalse(self._parse("0").retry_low_score)
        self.assertFalse(self._parse("off").retry_low_score)
        self.assertFalse(self._parse("no").retry_low_score)
        self.assertTrue(self._parse("true").retry_low_score)
        self.assertTrue(self._parse("yes").retry_low_score)
        self.assertTrue(self._parse("1").retry_low_score)

    def test_numeric_variants(self):
        self.assertFalse(self._parse(0).retry_low_score)
        self.assertTrue(self._parse(1).retry_low_score)

    def test_example_config_contains_switch(self):
        """config.example.json 必须包含 retry_low_score 示例且为合法布尔。"""
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                            "config.example.json")
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        self.assertIn("retry_low_score", data)
        self.assertTrue(data["retry_low_score"])


class RetryGateDefaultTests(unittest.TestCase):
    """重试门控取值：config 缺失或字段缺失时默认允许重做。"""

    def _allow_retry(self, config_holder):
        return bool(getattr(getattr(config_holder, "config", None), "retry_low_score", True))

    def test_no_config_attr(self):
        class Holder:
            pass

        self.assertTrue(self._allow_retry(Holder()))

    def test_config_missing_field(self):
        class Cfg:
            pass

        class Holder:
            config = Cfg()

        self.assertTrue(self._allow_retry(Holder()))

    def test_config_switch_off(self):
        class Holder:
            class config:
                retry_low_score = False

        self.assertFalse(self._allow_retry(Holder()))


if __name__ == "__main__":
    unittest.main()
