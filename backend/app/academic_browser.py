"""Own the local Web login companion; never expose its cookies to the renderer."""
import asyncio
import json
import os
import shutil
import subprocess

from fastapi import HTTPException

from .config import ROOT


class AcademicBrowser:
    def __init__(self):
        self.process = None
        self.lock = asyncio.Lock()

    def _exchange(self, payload):
        if self.process is None or self.process.poll() is not None:
            if payload["action"] == "logout":
                return {"ok": True}
            if payload["action"] != "login":
                return {"error": "请先打开教务系统并完成登录。", "status": 401}
            node = shutil.which("node")
            script = ROOT / "scripts/academic-browser.cjs"
            if not node or not script.is_file():
                return {"error": "教务登录组件缺失，请运行 python scripts/setup.py 后重启服务。", "status": 503}
            self.process = subprocess.Popen(
                [node, str(script)], cwd=ROOT, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                text=True, encoding="utf-8",
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        self.process.stdin.write(json.dumps(payload) + "\n")
        self.process.stdin.flush()
        return json.loads(self.process.stdout.readline())

    def _stop(self):
        process, self.process = self.process, None
        if process is None:
            return
        try:
            process.stdin.close()  # EOF closes the browser and its temporary session.
            process.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
            process.wait(timeout=5)
        finally:
            process.stdout.close()

    async def command(self, action: str, system: str | None = None):
        async with self.lock:
            try:
                result = await asyncio.wait_for(asyncio.to_thread(self._exchange, {"action": action, "system": system}), timeout=55)
            except (OSError, ValueError, asyncio.TimeoutError):
                await asyncio.to_thread(self._stop)
                raise HTTPException(503, "教务登录连接已中断，请重新打开登录窗口。") from None
            if result.get("error"):
                raise HTTPException(result.get("status", 503), result["error"])
            return result

    async def close(self):
        async with self.lock:
            await asyncio.to_thread(self._stop)
