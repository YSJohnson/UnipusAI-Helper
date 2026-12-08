"""进程重启：用当前解释器与启动参数重新拉起主程序。

重启直接调用 ``sys.executable``，不经过 ``启动 U校园助手.vbs`` 的单实例检测，
因此新进程不会被“已有进程在运行”挡住。命令行额外携带 ``--restart`` 标记并
设置 ``UNIPUS_RESTARTING=1``，便于任何启动器或单实例校验识别重启并放行。
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from .paths import PROJECT_ROOT

RESTART_FLAG = "--restart"
RESTART_ENV = "UNIPUS_RESTARTING"


def build_restart_command(executable=None, argv=None):
    """拼装重启命令行。

    使用列表形式传给 ``subprocess``，含空格或中文的路径无需手动加引号。
    默认沿用当前解释器与 ``sys.argv``，并补上重启标记。
    """
    command = [str(executable or sys.executable)]
    args = list(sys.argv if argv is None else argv)
    if not args:
        args = [str(PROJECT_ROOT / "UnipusAI_Helper.py")]
    command.extend(args)
    if RESTART_FLAG not in command[1:]:
        command.append(RESTART_FLAG)
    return command


def is_restart_invocation(argv=None):
    """判断命令行是否带有重启标记（首项视为解释器或程序路径）。"""
    args = list(sys.argv if argv is None else argv)
    return RESTART_FLAG in args[1:]


def launch_error_message(exc):
    """把启动失败异常转成界面可展示的降级提示。"""
    detail = str(exc).strip() or exc.__class__.__name__
    return "重启失败：%s。请手动关闭程序后重新启动。" % detail


def relaunch(executable=None, argv=None, cwd=None, popen=None, env=None):
    """启动新实例并返回 ``Popen``；调用方应在成功后退出旧实例。"""
    command = build_restart_command(executable, argv)
    child_env = dict(os.environ if env is None else env)
    child_env[RESTART_ENV] = "1"
    kwargs = {
        "cwd": str(cwd or PROJECT_ROOT),
        "env": child_env,
        "close_fds": True,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    return (popen or subprocess.Popen)(command, **kwargs)
