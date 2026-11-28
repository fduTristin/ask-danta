from pathlib import Path

from cryptography.fernet import Fernet
from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest

from app.academic import SyncRequest
from app.academic_session import AcademicSessionStore
from app.config import Settings
from app.main import create_app
from test_schedule import AUTH, HTML, COURSES, EXAMS, EVENT


class MemoryKeyring:
    def __init__(self):
        self.keys = {}

    def get_password(self, service, username):
        return self.keys.get((service, username))

    def set_password(self, service, username, value):
        self.keys[service, username] = value


@pytest.fixture
def ring(monkeypatch):
    ring = MemoryKeyring()
    monkeypatch.setattr('app.academic_session.system_keyring', lambda: ring)
    return ring


def test_encryption_restart_system_isolation_and_logout(tmp_path, ring):
    path = tmp_path / 'session.enc'
    auth = SyncRequest(**AUTH, remember_login=True)
    assert AcademicSessionStore(path).save(auth)
    assert b'synthetic-secret' not in path.read_bytes()
    restarted = AcademicSessionStore(path)
    assert restarted.load('undergraduate').cookies[0].value.get_secret_value() == 'synthetic-secret'
    with pytest.raises(HTTPException):
        restarted.load('postgraduate')
    # Losing the OS key cannot silently load or return plaintext credentials.
    ring.keys = {key: Fernet.generate_key().decode() for key in ring.keys}
    with pytest.raises(HTTPException):
        AcademicSessionStore(path).load('undergraduate')
    restarted.clear()
    assert not path.exists()


def test_opt_out_and_unavailable_keyring_never_write_plaintext(tmp_path, monkeypatch, ring):
    path = tmp_path / 'session.enc'
    store = AcademicSessionStore(path)
    assert store.save(SyncRequest(**AUTH, remember_login=True))
    assert not store.save(SyncRequest(**AUTH))
    assert not path.exists()
    assert store.load('undergraduate')
    def unavailable():
        raise RuntimeError('synthetic-secret')
    monkeypatch.setattr('app.academic_session.system_keyring', unavailable)
    assert not store.save(SyncRequest(**AUTH, remember_login=True))
    assert not path.exists()


def test_saved_sync_survives_backend_restart_expiry_and_network_failure(tmp_path, ring):
    mode = 'ok'
    def upstream(request):
        if mode == 'expired':
            return httpx.Response(302, headers={'location': 'https://id.fudan.edu.cn/login'})
        if mode == 'offline':
            raise httpx.ConnectError('synthetic-secret')
        assert 'synthetic-secret' in request.headers['cookie']
        if request.url.path.endswith('course-table'):
            return httpx.Response(200, text=HTML)
        if request.url.path.endswith('print-data'):
            return httpx.Response(200, json=COURSES)
        return httpx.Response(200, text=EXAMS)
    settings = Settings(session_db_file=tmp_path / 'history/chat.sqlite3')
    transport = httpx.MockTransport(upstream)
    options = {'system': 'undergraduate', 'remember_login': True}
    with TestClient(create_app(settings, transport)) as client:
        client.post('/api/schedule/events', json=EVENT)
        result = client.post('/api/schedule/sync', json={**AUTH, 'remember_login': True})
        assert result.status_code == 200 and result.json()['sync']['remembered']
    with TestClient(create_app(settings, transport)) as client:
        result = client.post('/api/schedule/sync-saved', json=options)
        assert result.status_code == 200 and len(result.json()['events']) == 4
        assert 'synthetic-secret' not in result.text and 'cookies' not in result.text
        before = result.json()
        mode = 'offline'
        assert client.post('/api/schedule/sync-saved', json=options).status_code == 502
        assert client.get('/api/schedule').json() == before
        assert (tmp_path / 'history/academic-session.enc').exists()
        mode = 'expired'
        assert client.post('/api/schedule/sync-saved', json=options).status_code == 401
        assert not (tmp_path / 'history/academic-session.enc').exists()
        assert client.get('/api/schedule').json() == before
        mode = 'ok'
        client.post('/api/schedule/sync', json={**AUTH, 'remember_login': True})
        assert client.post('/api/schedule/logout', json={}).status_code == 200
        assert client.post('/api/schedule/sync-saved', json=options).status_code == 401
        assert len(client.get('/api/schedule').json()['events']) == 4
