"""Remember only verified academic cookies, encrypted with an OS-held key."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

from cryptography.fernet import Fernet
from fastapi import HTTPException

from .academic import SyncRequest
from .campus_auth import restrict_file


def system_keyring():
    # Select OS storage explicitly; never fall back to a plaintext keyring.
    if sys.platform == "win32":
        from keyring.backends.Windows import WinVaultKeyring
        return WinVaultKeyring()
    if sys.platform == "darwin":
        from keyring.backends.macOS import Keyring
        return Keyring()
    from keyring.backends.SecretService import Keyring
    return Keyring()


class AcademicSessionStore:
    def __init__(self, path: Path):
        self.path = path
        self.service = "ask-danta-academic-" + hashlib.sha256(str(path.resolve()).encode()).hexdigest()[:24]
        self.current: SyncRequest | None = None

    def save(self, auth: SyncRequest) -> bool:
        self.current = auth.model_copy(deep=True)
        if not auth.remember_login:
            self._remove_file()
            return False
        temporary = None
        try:
            ring = system_keyring()
            key = ring.get_password(self.service, "session-key")
            if not key:
                key = Fernet.generate_key().decode()
                ring.set_password(self.service, "session-key", key)
            value = auth.model_dump(mode="json")
            value["cookies"] = [dict(cookie.model_dump(mode="json"), value=cookie.value.get_secret_value()) for cookie in auth.cookies]
            encrypted = Fernet(key.encode()).encrypt(json.dumps(value).encode())
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, name = tempfile.mkstemp(prefix=".academic-", dir=self.path.parent)
            os.close(fd)
            temporary = Path(name)
            restrict_file(temporary)
            temporary.write_bytes(encrypted)
            os.replace(temporary, self.path)
            return True
        except Exception:
            # Do not leave an older account's session available after a new login.
            self._remove_file()
            return False
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)

    def load(self, system: str) -> SyncRequest:
        auth = self.current
        if auth is None:
            try:
                if self.path.is_symlink() or self.path.stat().st_size > 256_000:
                    raise ValueError("Invalid session")
                key = system_keyring().get_password(self.service, "session-key")
                auth = SyncRequest.model_validate_json(Fernet(key.encode()).decrypt(self.path.read_bytes()))
            except Exception:
                raise HTTPException(401, "请连接教务系统，完成首次登录。") from None
        if auth.system != system:
            raise HTTPException(401, "请登录所选教务系统。")
        return auth.model_copy(deep=True)

    def clear(self):
        self.current = None
        self._remove_file()
        # The key alone grants no session; removing ciphertext revokes reuse.

    def _remove_file(self):
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            raise HTTPException(503, "无法清除记住的登录，请检查本地文件权限后重试。") from None
