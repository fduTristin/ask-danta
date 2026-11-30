import json

import httpx
from fastapi.testclient import TestClient

from app.main import create_app
from test_chat import call, completion
from test_research import config, floor, post, tools


RANK = {"overall": 5, "content": 2, "workload": 4, "assessment": 3}
REVIEW = {"id": 81, "title": "课程体验", "content": "练习有助于理解", "rank": RANK,
          "time_created": "2026-06-10T00:00:00Z", "reviewer_id": 9527}
COURSE = {"id": 31, "name": "测试课程", "teachers": "甲", "year": 2025, "semester": 3}
GROUP = {"id": 21, "name": "测试课程", "review_count": 1}


def test_browse_publish_and_validation(tmp_path):
    writes = []
    def upstream(request):
        assert request.url.host == "danke.fduhole.com"
        assert request.headers["authorization"] == "Bearer campus-test-access"
        if request.method == "POST":
            assert request.url.path == "/api/courses/31/reviews"
            writes.append(json.loads(request.content))
            return httpx.Response(201, json=REVIEW)
        if request.url.path.endswith("/random"):
            return httpx.Response(200, json={**REVIEW, "group_id": 21, "course": COURSE})
        return httpx.Response(200, json={**GROUP, "course_list": [{**COURSE, "review_list": [
            REVIEW, {**REVIEW, "id": 82, "deleted": True}]}]})
    with TestClient(create_app(config(tmp_path), httpx.MockTransport(upstream))) as client:
        assert client.get("/api/danke/random").json()["group_id"] == 21
        reviews = client.get("/api/danke/groups/21").json()["course_list"][0]["review_list"]
        assert len(reviews) == 1 and "reviewer_id" not in reviews[0]
        body = {key: REVIEW[key] for key in ("title", "content", "rank")}
        path = "/api/danke/courses/31/reviews"
        assert client.post(path, json={**body, "title": " "}).status_code == 422
        assert client.post(path, json=body, headers={"Origin": "https://outside.invalid"}).status_code == 403
        assert client.post(path, json=body).status_code == 201
        assert writes == [body]


def test_review_and_forum_citations_and_web_isolation(tmp_path):
    turn = 0
    def upstream(request):
        nonlocal turn
        if request.url.host == "danke.fduhole.com":
            if request.url.path.endswith("/search"):
                assert request.url.params["query"] == "测试课程"
                return httpx.Response(200, json={"items": [GROUP]})
            return httpx.Response(200, json={**GROUP, "course_list": [{**COURSE, "review_list": [REVIEW]}]})
        if request.url.host == "forum.fduhole.com":
            return httpx.Response(200, json=[floor()])
        turn += 1
        body = json.loads(request.content)
        if turn == 1:
            assert {"search_course_reviews", "read_course_reviews", "search_campus_posts"} <= tools(body)
            return completion(None, [call("groups", "search_course_reviews", '{"query":"测试课程"}')])
        if turn == 2:
            return completion(None, [call("reviews", "read_course_reviews", '{"group_id":21}'),
                                     call("forum", "search_campus_posts", '{"query":"测试课程"}')])
        if turn == 3:
            return completion("蛋壳提到练习 [C1]，树洞也有同学分享经历 [C2]。")
        assert "read_course_reviews" not in tools(body)
        assert REVIEW["content"] not in json.dumps(body, ensure_ascii=False)
        return completion("本轮仅使用网页。")
    with TestClient(create_app(config(tmp_path), httpx.MockTransport(upstream))) as client:
        sid = client.post("/api/sessions").json()["session_id"]
        final = post(client, sid, "all", "测试课程评价如何？")[-1]
        reviews, forum = final["message"]["sources"]
        assert reviews["review_id"] == 81 and reviews["title"].startswith("蛋壳")
        assert reviews["published_at"] == REVIEW["time_created"]
        assert forum["hole_id"] == 12 and final["campus_pages"] == 3
        assert not post(client, sid, "web")[-1]["message"]["sources"]


def test_publish_does_not_retry_or_echo_upstream_failure(tmp_path):
    attempts = []
    def upstream(request):
        attempts.append(request.method)
        return httpx.Response(503, text="private upstream response")
    with TestClient(create_app(config(tmp_path), httpx.MockTransport(upstream))) as client:
        response = client.post("/api/danke/courses/31/reviews",
                               json={key: REVIEW[key] for key in ("title", "content", "rank")})
        assert response.status_code == 502
        assert response.json()["error"]["code"] == "danke_upstream_error"
        assert "private upstream" not in response.text
        assert attempts == ["POST"]


def test_vote_uses_authenticated_patch_and_projects_server_state(tmp_path):
    calls = []
    def upstream(request):
        assert request.method == "PATCH"
        assert str(request.url) == "https://danke.fduhole.com/api/reviews/81"
        assert request.headers["authorization"] == "Bearer campus-test-access"
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={**REVIEW, "vote": 1, "remark": 7})
    with TestClient(create_app(config(tmp_path), httpx.MockTransport(upstream))) as client:
        path = "/api/danke/reviews/81/vote"
        assert client.patch(path, json={"upvote": "false"}).status_code == 422
        assert client.patch(path, json={"upvote": True}, headers={"Origin": "https://outside.invalid"}).status_code == 403
        response = client.patch(path, json={"upvote": True})
        assert response.json() == {"id": 81, "vote": 1, "remark": 7}
        assert calls == [{"upvote": True}]
