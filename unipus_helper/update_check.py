"""启动时的版本更新检查：只提示，不自动下载或安装。

版本来源按顺序尝试：
1. GitHub Releases API 的最新 Release 标签（今后发布 Release 后无需改结构）；
2. 回退到 `main` 分支 `UnipusAI_Helper.py` 中的 `APP_VERSION`（当前分发方式）。
"""

from __future__ import annotations

import json
import re
import threading
import urllib.request

GITHUB_REPO = "YSJohnson/UnipusAI-Helper"
REPO_URL = "https://github.com/" + GITHUB_REPO
RELEASES_API_URL = "https://api.github.com/repos/" + GITHUB_REPO + "/releases/latest"
MAIN_RAW_URL = "https://raw.githubusercontent.com/" + GITHUB_REPO + "/main/UnipusAI_Helper.py"

DEFAULT_TIMEOUT = 5.0
UNAVAILABLE_MESSAGE = "检查更新暂时不可用"

_VERSION_RE = re.compile(r'^\s*APP_VERSION\s*=\s*["\']([^"\']+)["\']', re.MULTILINE)
_NUMBER_RE = re.compile(r"\d+(?:\.\d+)*")


class UpdateUnavailable(RuntimeError):
    """远端返回空 body / 非 JSON 等可预期的临时故障，统一映射为“暂时不可用”。"""


def version_key(value):
    """把版本号转换成整数元组，忽略前缀 v 和非数字后缀。"""
    match = _NUMBER_RE.search(str(value or ""))
    if not match:
        return ()
    return tuple(int(part) for part in match.group(0).split("."))


def compare_versions(left, right):
    """按数字分段比较版本号；3.9.9 < 3.9.20。缺少的分段按 0 处理。"""
    left_key, right_key = version_key(left), version_key(right)
    width = max(len(left_key), len(right_key))
    left_key += (0,) * (width - len(left_key))
    right_key += (0,) * (width - len(right_key))
    if left_key > right_key:
        return 1
    if left_key < right_key:
        return -1
    return 0


def is_newer_version(candidate, current):
    return compare_versions(candidate, current) > 0


def normalize_version(value):
    match = _NUMBER_RE.search(str(value or ""))
    return match.group(0) if match else ""


def extract_app_version(source):
    """从 UnipusAI_Helper.py 源码中提取 APP_VERSION。"""
    match = _VERSION_RE.search(str(source or ""))
    return match.group(1).strip() if match else ""


def _read(url, opener, timeout):
    with opener(url, timeout=timeout) as response:
        body = response.read()
    if not body:
        # 正式环境偶发 status=0/空 body：属于可预期的临时故障，不能当意外异常
        raise UpdateUnavailable("响应 body 为空")
    return body


def _fetch_release_version(opener, timeout):
    body = _read(RELEASES_API_URL, opener, timeout)
    try:
        payload = json.loads(body.decode("utf-8", "replace"))
    except ValueError as exc:
        raise UpdateUnavailable("Releases 返回内容不是有效 JSON") from exc
    tag = str((payload or {}).get("tag_name") or (payload or {}).get("name") or "").strip()
    if tag.casefold().startswith("userscript-"):
        raise ValueError("油猴版 Release，继续检查桌面版 main")
    version = normalize_version(tag)
    if not version:
        raise ValueError("Releases 中没有可用的版本号")
    return version


def _fetch_raw_version(opener, timeout):
    source = _read(MAIN_RAW_URL, opener, timeout).decode("utf-8", "replace")
    version = extract_app_version(source)
    if not version:
        raise ValueError("main 分支的 APP_VERSION 解析失败")
    return version


def fetch_latest_version(opener=None, timeout=DEFAULT_TIMEOUT):
    """优先取 Releases，失败后回退到 main 分支源码；都失败时抛异常。"""
    opener = opener or urllib.request.urlopen
    reasons = []
    unavailable = False
    for label, fetcher in (("releases", _fetch_release_version), ("main", _fetch_raw_version)):
        try:
            return {"version": fetcher(opener, timeout), "source": label}
        except UpdateUnavailable as exc:
            unavailable = True
            reasons.append("%s: %s" % (label, exc))
        except Exception as exc:  # noqa: BLE001 - 任意网络/解析失败都继续回退
            reasons.append("%s: %s" % (label, type(exc).__name__))
    if unavailable:
        raise UpdateUnavailable("；".join(reasons))
    raise RuntimeError("；".join(reasons) or "无法获取最新版本")


def check_for_update(current_version, enabled=True, opener=None, timeout=DEFAULT_TIMEOUT, logger=None):
    """检查是否有新版本。开关关闭时完全不发请求；任何失败返回 None。"""
    if not enabled:
        return None
    try:
        latest = fetch_latest_version(opener=opener, timeout=timeout)
    except Exception as exc:  # noqa: BLE001 - 更新检查失败必须静默
        if logger is not None:
            if isinstance(exc, UpdateUnavailable):
                logger.debug("%s：%s", UNAVAILABLE_MESSAGE, exc)
            else:
                logger.debug("更新检查失败（已忽略）：%s", exc)
        return None
    if not is_newer_version(latest["version"], current_version):
        if logger is not None:
            logger.debug("更新检查：当前 v%s 已是最新", current_version)
        return None
    message = "发现新版本 v%s（当前 v%s），请 git pull 更新：%s" % (
        latest["version"], current_version, REPO_URL)
    if logger is not None:
        logger.info(message)
    return {
        "version": latest["version"],
        "source": latest["source"],
        "current": str(current_version),
        "url": REPO_URL,
        "message": message,
    }


def start_update_check(current_version, enabled=True, opener=None, timeout=DEFAULT_TIMEOUT,
                       logger=None, on_result=None):
    """后台线程执行检查，不阻塞启动；关闭或失败时不回调。"""
    if not enabled:
        if logger is not None:
            logger.debug("更新检查已关闭，未发起请求")
        return None

    def worker():
        result = check_for_update(current_version, enabled=True, opener=opener,
                                  timeout=timeout, logger=logger)
        if result is not None and on_result is not None:
            try:
                on_result(result)
            except Exception:  # noqa: BLE001 - 回调失败不应影响主流程
                pass

    thread = threading.Thread(target=worker, daemon=True, name="update-check")
    thread.start()
    return thread
