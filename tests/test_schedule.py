from datetime import date
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app.academic import course_events, exam_events, semester_info
from app.config import Settings
from app.main import create_app


HTML = '''<select id="allSemesters"><option value="1">旧学期</option><option selected value="2">本学期</option></select>
<script>var semesters = JSON.parse('[{"id":1,"startDate":"2026-02-22"},{"id":2,"startDate":"2026-09-06"}]');</script>'''
COURSES = {"studentTableVms": [{"id": 42, "activities": [{"courseName": "合成课程", "weekday": 7, "startUnit": 1, "endUnit": 2, "weekIndexes": [2, 3], "room": "H101", "teachers": ["合成教师"]}]}]}
EXAMS = '''<table class="exam-table"><tbody><tr data-finished="false"><td><div class="time">2026-11-30 08:30~10:30</div><div><span>邯郸</span><span>六教</span><span>H6506</span></div></td><td><div><span>合成考试</span><span>001</span><span>闭卷</span></div></td><td>携带证件</td><td>未结束</td></tr></tbody></table>'''
EVENT = {"title": "手动课程", "kind": "course", "start": "2026-11-30T08:00", "end": "2026-11-30T09:00", "repeat_until": "2026-12-14"}
AUTH = {"system": "undergraduate", "cookies": [{"name": "session", "value": "synthetic-secret", "domain": "fdjwgl.fudan.edu.cn"}]}


def test_parsers_handle_semester_sunday_and_pg_week_zero():
    semester, first = semester_info(HTML)
    assert semester == "2" and first == date(2026, 9, 7)
    courses = course_events(COURSES, first)
    assert str(courses[0].start) == "2026-09-13 08:00:00"
    assert str(courses[0].end) == "2026-09-13 09:40:00"
    pg = course_events({"results": [{"KCMC": "研究生课程", "XQ": 1, "KSJCDM": 3, "ZCBH": "101", "JSXM": None}]}, first, True)
    assert [item.start.date() for item in pg] == [date(2026, 9, 7), date(2026, 9, 21)]
    exams, pending = exam_events(EXAMS)
    assert pending == 0 and exams[0].title == "合成考试"
    assert exams[0].location == "邯郸 六教 H6506"
    with pytest.raises(ValueError):
        exam_events('<html>login</html>')


def test_crud_validation_restart_and_origin(tmp_path):
    settings = Settings(session_db_file=tmp_path / "history/chat.sqlite3")
    app = create_app(settings)
    with TestClient(app) as client:
        assert client.get('/api/schedule').json() == {"events": [], "sync": None}
        value = client.post('/api/schedule/events', json=EVENT).json()
        id_ = value['events'][0]['id']
        assert client.put(f'/api/schedule/events/{id_}', json={**EVENT, "title": "修改课程"}).status_code == 200
        assert client.post('/api/schedule/events', json={**EVENT, "end": EVENT['start']}).status_code == 422
        assert client.post('/api/schedule/events', json={**EVENT, "end": "2026-12-01T07:00"}).status_code == 422
        assert client.post('/api/schedule/events', json={**EVENT, "repeat_until": "2028-01-01"}).status_code == 422
        assert client.post('/api/schedule/events', json=EVENT, headers={"origin": "https://foreign.example"}).status_code == 403
        result = client.post('/api/schedule/sync', json={**AUTH, "system": "invalid"})
        assert result.status_code == 422 and 'synthetic-secret' not in result.text
    with TestClient(create_app(settings)) as client:
        assert client.get('/api/schedule').json()['events'][0]['title'] == '修改课程'
        assert client.delete(f'/api/schedule/events/{id_}').json()['events'] == []


def test_sync_is_atomic_idempotent_and_preserves_manual(tmp_path):
    fail = False
    def handler(request):
        assert request.url.host == 'fdjwgl.fudan.edu.cn'
        assert 'synthetic-secret' in request.headers['cookie']
        if request.url.path.endswith('course-table'):
            return httpx.Response(302, headers={"location": "/student/for-std/course-table/index"})
        if request.url.path.endswith('course-table/index'):
            return httpx.Response(200, text=HTML)
        if request.url.path.endswith('print-data'):
            return httpx.Response(200, json=COURSES)
        return httpx.Response(200, text='login' if fail else EXAMS)
    app = create_app(Settings(session_db_file=tmp_path / 'history/chat.sqlite3'), httpx.MockTransport(handler))
    with TestClient(app) as client:
        client.post('/api/schedule/events', json=EVENT)
        for _ in range(2):
            result = client.post('/api/schedule/sync', json=AUTH)
            assert result.status_code == 200
            assert len(result.json()['events']) == 4
            assert 'synthetic-secret' not in result.text
        imported = next(item for item in result.json()['events'] if item['source'] == 'academic')
        assert client.delete('/api/schedule/events/' + imported['id']).status_code == 409
        before = client.get('/api/schedule').json()
        fail = True
        assert client.post('/api/schedule/sync', json=AUTH).status_code == 502
        assert client.get('/api/schedule').json() == before
        cleared = client.delete('/api/schedule/imported').json()
        assert len(cleared['events']) == 1 and cleared['events'][0]['source'] == 'manual'
        assert cleared['sync'] is None


def test_redirect_and_unscoped_cookies_do_not_leak(tmp_path):
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(302, headers={"location": "https://foreign.example"})
    with TestClient(create_app(Settings(session_db_file=tmp_path / 'history/chat.sqlite3'), httpx.MockTransport(handler))) as client:
        assert client.post('/api/schedule/sync', json={**AUTH, "cookies": [{**AUTH['cookies'][0], "domain": "foreign.example"}]}).status_code == 401
        assert requests == []
        assert client.post('/api/schedule/sync', json=AUTH).status_code == 401
        assert len(requests) == 1


def test_postgraduate_sync_requires_monday_and_preserves_manual_exam(tmp_path):
    seen = []
    def handler(request):
        seen.append(request.url.host)
        return httpx.Response(200, json={"results": [{"KCMC": "合成研究生课程", "XQ": 1, "KSJCDM": 1, "ZCBH": "11"}]})
    auth = {"system": "postgraduate_backup", "cookies": [{"name": "session", "value": "synthetic", "domain": "yjsxktest.fudan.sh.cn"}]}
    with TestClient(create_app(Settings(session_db_file=tmp_path / 'history/chat.sqlite3'), httpx.MockTransport(handler))) as client:
        client.post('/api/schedule/events', json={**EVENT, "kind": "exam"})
        assert client.post('/api/schedule/sync', json=auth).status_code == 422
        result = client.post('/api/schedule/sync', json={**auth, "semester_start": "2026-09-07"})
        assert result.status_code == 200
        assert len(result.json()['events']) == 3
        assert result.json()['sync']['warnings']
        assert seen == ['yjsxktest.fudan.sh.cn']
