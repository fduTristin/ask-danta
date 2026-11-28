import asyncio
from unittest.mock import AsyncMock

from fastapi import HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest

from app.academic_browser import AcademicBrowser
from app.config import Settings
from app.main import create_app
from test_schedule import AUTH, COURSES, EVENT, EXAMS, HTML


def test_web_login_sync_logout_and_failures_preserve_schedule(tmp_path):
    def upstream(request):
        assert 'synthetic-secret' in request.headers['cookie']
        if request.url.path.endswith('course-table'):
            return httpx.Response(200, text=HTML)
        if request.url.path.endswith('print-data'):
            return httpx.Response(200, json=COURSES)
        return httpx.Response(200, text=EXAMS)

    app = create_app(Settings(session_db_file=tmp_path / 'history/chat.sqlite3'), httpx.MockTransport(upstream))
    with TestClient(app) as client:
        browser = app.state.academic_browser
        browser.command = AsyncMock(return_value={"ok": True})
        browser.close = AsyncMock()
        client.post('/api/schedule/events', json=EVENT)
        assert client.post('/api/schedule/login', json={"system": "undergraduate"}).json() == {"ok": True}
        browser.command.assert_awaited_with('login', 'undergraduate')
        browser.command.return_value = {"cookies": AUTH['cookies']}
        result = client.post('/api/schedule/sync-session', json={"system": "undergraduate"})
        assert result.status_code == 200
        assert len(result.json()['events']) == 4
        assert 'synthetic-secret' not in result.text and 'cookies' not in result.text
        before = result.json()
        browser.command.side_effect = HTTPException(401, '请重新登录。')
        assert client.post('/api/schedule/sync-session', json={"system": "undergraduate"}).status_code == 401
        assert not app.state.schedule_syncing
        assert client.get('/api/schedule').json() == before
        browser.command.side_effect = None
        assert client.post('/api/schedule/logout', json={}).json() == {"ok": True}
        browser.command.assert_awaited_with('logout')
        assert client.get('/api/schedule').json() == before
    browser.close.assert_awaited_once()


def test_web_login_origin_validation_and_sync_exclusion(tmp_path):
    app = create_app(Settings(session_db_file=tmp_path / 'history/chat.sqlite3'))
    with TestClient(app) as client:
        browser = app.state.academic_browser
        browser.command = AsyncMock()
        for endpoint in ['login', 'logout', 'sync-session']:
            assert client.post('/api/schedule/' + endpoint, json={"system": "undergraduate"}, headers={"origin": "https://evil.example"}).status_code == 403
            assert client.post('/api/schedule/' + endpoint, content='{}', headers={"content-type": "text/plain"}).status_code == 415
        assert client.post('/api/schedule/login', json={"system": "https://evil.example"}).status_code == 422
        assert client.post('/api/schedule/sync-session', json=AUTH).status_code == 422
        app.state.schedule_syncing = True
        for endpoint in ['login', 'logout', 'sync-session']:
            assert client.post('/api/schedule/' + endpoint, json={"system": "undergraduate"}).status_code == 409
        browser.command.assert_not_awaited()


def test_companion_transport_errors_are_redacted_and_cleaned(monkeypatch):
    async def run():
        browser = AcademicBrowser()
        stops = []
        def broken(payload):
            raise ValueError('synthetic-secret')
        monkeypatch.setattr(browser, '_exchange', broken)
        monkeypatch.setattr(browser, '_stop', lambda: stops.append(True))
        with pytest.raises(HTTPException) as error:
            await browser.command('login', 'undergraduate')
        assert error.value.status_code == 503
        assert 'synthetic-secret' not in str(error.value)
        assert stops == [True]
    asyncio.run(run())


def test_companion_real_process_no_login_and_shutdown():
    async def run():
        browser = AcademicBrowser()
        with pytest.raises(HTTPException) as error:
            await browser.command('cookies', 'undergraduate')
        assert error.value.status_code == 401
        assert browser.process is None
        assert await browser.command('logout') == {"ok": True}
        # Invalid selection starts the real pipe helper without opening a browser.
        with pytest.raises(HTTPException) as error:
            await browser.command('login', 'invalid')
        assert error.value.status_code == 422
        process = browser.process
        assert process.poll() is None
        await browser.close()
        assert process.poll() == 0
    asyncio.run(run())
