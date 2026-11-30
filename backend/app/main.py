from contextlib import asynccontextmanager
import asyncio
import json
from copy import deepcopy
from datetime import datetime, timezone
from uuid import UUID
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from pydantic import ValidationError
from fastapi import FastAPI, Request, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.background import BackgroundTask

from .danke import router as danke_router
from .config import Settings
from .runtime_settings import SETTINGS_FILE, RuntimeSettingsStore, SettingsStorageError, SettingsPatch, public_settings
from .search import SearchError, SearchRequest, SearchResponse, SearchService
from .model import ModelError, ModelService
from .agent import Agent, ChatRequest, Session
from .campus import CampusService, CampusPage, CampusSearchRequest, CampusThreadRequest
from .campus_auth import CampusError, CampusLoginRequest
from .sessions import SessionStore, SessionStorageError, SessionUpdate, SessionFork, SessionEdit, fork_session
from .progress import Progress
from .schedule import EventInput, ScheduleStore
from .academic_identity import IdentityLogin, authenticate
from .academic import SyncOptions, SyncRequest, fetch_schedule
from .academic_browser import AcademicBrowser
from .academic_session import AcademicSessionStore
import sqlite3


def create_app(settings: Settings | None = None, transport=None, *, settings_file: Path | None = None) -> FastAPI:
    # Injected applications (tests/demos) keep settings beside their own history.
    settings_file = settings_file or (settings.sessions_path.parent / "settings.json" if settings else SETTINGS_FILE)
    settings = settings or Settings()
    settings_store = RuntimeSettingsStore(settings, settings_file)
    settings = settings_store.load()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        async with httpx.AsyncClient(
            timeout=settings.http_timeout_seconds, transport=transport,
            follow_redirects=False, trust_env=False,
        ) as client:
            app.state.client = client
            app.state.search = SearchService(settings, client)
            app.state.campus = CampusService(settings, client)
            app.state.agent = Agent(settings, ModelService(settings, client), app.state.search, campus=app.state.campus)
            app.state.store = SessionStore(settings.sessions_path)
            app.state.sessions = app.state.store.load()
            app.state.schedule = ScheduleStore(settings.sessions_path.parent / "schedule.sqlite3")
            app.state.schedule_syncing = False
            app.state.academic_browser = AcademicBrowser()
            app.state.academic_session = AcademicSessionStore(settings.sessions_path.parent / "academic-session.enc")
            app.state.active_tasks = {}
            app.state.cancellations = {}
            try:
                yield
            finally:
                await app.state.academic_browser.close()
                tasks = list(app.state.active_tasks.values())
                for task in tasks:
                    task.cancel()
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
                app.state.sessions.clear()
                app.state.store.close()
                app.state.schedule.db.close()

    app = FastAPI(title="Ask Danta", version="1.0.1", lifespan=lifespan)

    app.include_router(danke_router)

    @app.exception_handler(SettingsStorageError)
    async def settings_storage_error(request: Request, exc: SettingsStorageError):
        return JSONResponse(status_code=503, content={"error": {"code": "settings_storage_error", "message": str(exc)}},
                            headers={"Cache-Control": "no-store"})

    @app.middleware("http")
    async def protect_settings(request: Request, call_next):
        if request.url.path == "/api/settings" or request.url.path.startswith(("/api/schedule", "/api/danke/")):
            origin = request.headers.get("origin")
            try:
                foreign = bool(origin and (urlsplit(origin).hostname != request.url.hostname or urlsplit(origin).scheme not in ("http", "https")))
            except ValueError:
                foreign = True
            if foreign or request.headers.get("sec-fetch-site") == "cross-site":
                return JSONResponse(status_code=403, content={"detail": "请从本机应用设置页操作。"})
            if request.method in ("PATCH", "POST", "PUT") and request.headers.get("content-type", "").split(";")[0] != "application/json":
                return JSONResponse(status_code=415, content={"detail": "设置请求必须使用 JSON。"})
        response = await call_next(request)
        if request.url.path == "/api/settings" or request.url.path.startswith(("/api/schedule", "/api/danke/")):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(SessionStorageError)
    async def storage_error_handler(request: Request, exc: SessionStorageError):
        return JSONResponse(status_code=503, content={"error": {"code": "history_storage_error", "message": str(exc)}})

    @app.exception_handler(SearchError)
    @app.exception_handler(ModelError)
    @app.exception_handler(CampusError)
    async def search_error_handler(request: Request, exc: SearchError):
        # Never forward upstream responses, request headers, or credentials.
        return JSONResponse(status_code=exc.status, content={"error": {"code": exc.code, "message": exc.message}})

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(request: Request, exc: RequestValidationError):
        if request.url.path.startswith("/api/schedule"):
            return JSONResponse(status_code=422, content={"detail": "日程格式无效，请检查标题、起止时间和重复日期。"})
        if request.url.path == "/api/settings":
            return JSONResponse(status_code=422, content={"error": {"code": "settings_invalid", "message": "设置格式无效，请检查地址、参数范围和字段类型。"}},
                                headers={"Cache-Control": "no-store"})
        if request.url.path == "/api/campus/login":
            # FastAPI's default validation errors may include raw request input,
            # including the whole body for malformed JSON. Never echo login data.
            return JSONResponse(status_code=422, content={"error": {
                "code": "campus_invalid_login", "message": "请输入有效邮箱和非空密码。",
            }}, headers={"Cache-Control": "no-store"})
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(sqlite3.Error)
    async def schedule_storage_error(request: Request, exc):
        return JSONResponse(status_code=503, content={"detail": "本地数据保存失败，请检查磁盘空间后重试。"})

    @app.get("/api/schedule")
    async def read_schedule():
        return app.state.schedule.read()

    @app.post("/api/schedule/events")
    async def create_event(body: EventInput):
        return app.state.schedule.save(body)

    @app.put("/api/schedule/events/{event_id}")
    async def update_event(event_id: UUID, body: EventInput):
        return app.state.schedule.save(body, str(event_id))

    @app.delete("/api/schedule/events/{event_id}")
    async def delete_event(event_id: UUID):
        return app.state.schedule.delete(str(event_id))

    @app.delete("/api/schedule/imported")
    async def clear_imported_schedule():
        if app.state.schedule_syncing:
            raise HTTPException(409, "请等待同步完成后再移除。")
        return app.state.schedule.clear_sync()

    @app.post("/api/schedule/login")
    async def academic_login(body: SyncOptions):
        if app.state.schedule_syncing:
            raise HTTPException(409, "请等待同步完成后再登录。")
        await app.state.academic_browser.command("login", body.system)
        return {"ok": True}

    @app.post("/api/schedule/logout")
    async def academic_logout():
        if app.state.schedule_syncing:
            raise HTTPException(409, "请等待同步完成后再退出。")
        await asyncio.to_thread(app.state.academic_session.clear)
        await app.state.academic_browser.command("logout")
        return {"ok": True}

    async def sync_and_remember(body: SyncRequest):
        events, meta = await fetch_schedule(body, transport)
        remembered = await asyncio.to_thread(app.state.academic_session.save, body)
        meta["remembered"] = remembered
        if body.remember_login and not remembered:
            meta["warnings"].append("本次同步已完成，但系统钥匙串不可用，登录仅在本次运行期间保留。")
        return app.state.schedule.replace_sync(events, meta)

    @app.post("/api/schedule/identity-login")
    async def identity_login(body: IdentityLogin):
        if app.state.schedule_syncing:
            raise HTTPException(409, "日程正在同步，请稍候。")
        app.state.schedule_syncing = True
        try:
            auth = await authenticate(body, transport)
            return await sync_and_remember(auth)
        finally:
            app.state.schedule_syncing = False

    @app.post("/api/schedule/sync-saved")
    async def synchronize_saved_schedule(body: SyncOptions):
        if app.state.schedule_syncing:
            raise HTTPException(409, "日程正在同步，请稍候。")
        app.state.schedule_syncing = True
        try:
            auth = await asyncio.to_thread(app.state.academic_session.load, body.system)
            auth.semester_start = body.semester_start
            auth.remember_login = body.remember_login
            return await sync_and_remember(auth)
        except HTTPException as exc:
            if exc.status_code == 401:
                # Only clear this system's rejected session, not another account selection.
                try:
                    await asyncio.to_thread(app.state.academic_session.load, body.system)
                except HTTPException:
                    pass
                else:
                    await asyncio.to_thread(app.state.academic_session.clear)
            raise
        finally:
            app.state.schedule_syncing = False

    @app.post("/api/schedule/sync-session")
    async def synchronize_browser_schedule(body: SyncOptions):
        if app.state.schedule_syncing:
            raise HTTPException(409, "日程正在同步，请稍候。")
        app.state.schedule_syncing = True
        try:
            session = await app.state.academic_browser.command("cookies", body.system)
            auth = SyncRequest(**body.model_dump(), cookies=session["cookies"])
            return await sync_and_remember(auth)
        finally:
            app.state.schedule_syncing = False

    @app.post("/api/schedule/sync")
    async def synchronize_schedule(body: SyncRequest):
        if app.state.schedule_syncing:
            raise HTTPException(409, "日程正在同步，请稍候。")
        app.state.schedule_syncing = True
        try:
            return await sync_and_remember(body)
        finally:
            app.state.schedule_syncing = False

    @app.get("/api/settings")
    async def read_settings():
        return public_settings(settings)

    @app.patch("/api/settings")
    async def update_settings(body: SettingsPatch):
        nonlocal settings
        if any(session.busy for session in app.state.sessions.values()):
            raise HTTPException(409, "请等待回答完成或停止回答后保存设置。")
        try:
            updated = settings_store.save(body.model_dump(exclude_unset=True))
        except ValidationError:
            raise HTTPException(422, "设置无效，请检查模型地址、名称和参数范围。") from None
        settings = updated
        client = app.state.client
        app.state.search = SearchService(settings, client)
        app.state.campus = CampusService(settings, client)
        app.state.agent = Agent(settings, ModelService(settings, client), app.state.search, campus=app.state.campus)
        return public_settings(settings)

    @app.get("/api/health")
    async def health():
        return {
            "status": "ok", "stage": 6,
            "model": {
                "name": settings.model_name,
                "configured": bool(settings.model_api_key.get_secret_value()),
                "available": False,
                "chat_enabled": bool(settings.model_api_key.get_secret_value()),
                "thinking": settings.model_thinking,
                "max_tokens": settings.model_max_tokens,
                "answer_review_enabled": settings.answer_review_enabled,
            },
            "search": {
                "provider": settings.search_provider,
                "configured": settings.search_configured,
                "is_mock": settings.search_provider == "mock",
            },
            "campus": {"credentials_present": settings.auth_path.is_file(), "available": False,
                       "auth_state": app.state.campus.auth_state(),
                       "tools_enabled": app.state.campus.auth_state() == "configured"},
            "skills": [app.state.agent.skill.name],
            "budgets": {
                "http_timeout_seconds": settings.http_timeout_seconds,
                "model_timeout_seconds": settings.model_timeout_seconds,
                "search_timeout_seconds": settings.search_timeout,
                "max_tool_calls": settings.max_tool_calls,
                "max_campus_pages": settings.max_campus_pages,
                "request_budget_seconds": settings.request_budget_seconds,
            },
        }

    @app.post("/api/search", response_model=SearchResponse)
    async def search(body: SearchRequest, request: Request):
        return await request.app.state.search.search(body.query)

    @app.post("/api/campus/search", response_model=CampusPage)
    async def campus_search(body: CampusSearchRequest, request: Request):
        return await campus_within_budget(request.app.state.campus.search_campus_posts(**body.model_dump()))

    @app.post("/api/campus/login")
    async def campus_login(body: CampusLoginRequest, request: Request):
        await campus_within_budget(request.app.state.campus.login(body.email, body.password.get_secret_value()))
        return JSONResponse(content={"authenticated": True, "message": "登录成功，凭据已保存在本机。"},
                            headers={"Cache-Control": "no-store"})

    @app.post("/api/campus/thread", response_model=CampusPage)
    async def campus_thread(body: CampusThreadRequest, request: Request):
        return await campus_within_budget(request.app.state.campus.read_campus_thread(**body.model_dump()))

    async def campus_within_budget(operation):
        try:
            async with asyncio.timeout(settings.request_budget_seconds):
                return await operation
        except TimeoutError:
            raise CampusError("campus_request_budget_exhausted", "树洞请求已达到总时长预算。", 504) from None

    def get_session(session_id: UUID) -> Session:
        session = app.state.sessions.get(str(session_id))
        if session is None:
            raise HTTPException(404, "会话不存在或已删除，请选择其他会话。")
        return session

    def ensure_idle(session: Session):
        if session.busy:
            raise HTTPException(409, "本会话正在回答，请等待完成或停止请求后重试。")

    @app.post("/api/sessions", status_code=201)
    async def create_session():
        session = Session()
        app.state.store.save(session)
        app.state.sessions[session.id] = session
        return session.public()

    @app.get("/api/sessions")
    async def list_sessions():
        sessions = [s for s in app.state.sessions.values() if s.messages or s.pending_question or s.title != "新对话"]
        return {"sessions": [s.summary() for s in sorted(sessions, key=lambda s: s.updated_at, reverse=True)]}

    @app.patch("/api/sessions/{session_id}")
    async def update_session(session_id: UUID, body: SessionUpdate):
        session = get_session(session_id)
        ensure_idle(session)
        changed = deepcopy(session)
        for key, value in body.model_dump(exclude_none=True).items():
            setattr(changed, key, value)
        changed.updated_at = datetime.now(timezone.utc).isoformat()
        app.state.store.save(changed)
        session.__dict__.update(changed.__dict__)
        return session.public()

    @app.get("/api/sessions/{session_id}")
    async def read_session(session_id: UUID):
        return get_session(session_id).public()

    @app.post("/api/sessions/{session_id}/fork", status_code=201)
    async def fork_conversation(session_id: UUID, body: SessionFork):
        session = get_session(session_id)
        ensure_idle(session)
        if len(session.messages) != body.expected_message_count:
            raise HTTPException(409, "对话已更新，请刷新后重新编辑。")
        if body.message_index >= len(session.messages) or session.messages[body.message_index]["role"] != "user":
            raise HTTPException(422, "请选择需要编辑的用户消息。")
        branch = fork_session(session, body.message_index)
        app.state.store.save(branch)
        app.state.sessions[branch.id] = branch
        return branch.public()

    @app.post("/api/sessions/{session_id}/edit")
    async def edit_conversation(session_id: UUID, body: SessionEdit):
        session = get_session(session_id)
        ensure_idle(session)
        if len(session.messages) != body.expected_message_count:
            raise HTTPException(409, "对话已更新，请刷新后重新编辑。")
        if body.message_index >= len(session.messages) or session.messages[body.message_index]["role"] != "user":
            raise HTTPException(422, "请选择需要编辑的用户消息。")
        prefix = fork_session(session, body.message_index)
        changed = deepcopy(session)
        changed.history = prefix.history
        changed.web_history = prefix.web_history
        changed.messages = prefix.messages
        changed.sources = prefix.sources
        changed.pending_question = body.message
        changed.interrupted = True
        changed.progress = None
        changed.updated_at = datetime.now(timezone.utc).isoformat()
        app.state.store.save(changed)
        session.__dict__.update(changed.__dict__)
        return session.public()

    @app.post("/api/sessions/{session_id}/retry")
    async def retry_conversation(session_id: UUID, body: SessionFork):
        session = get_session(session_id)
        ensure_idle(session)
        if len(session.messages) != body.expected_message_count:
            raise HTTPException(409, "对话已更新，请刷新后重新发送。")
        index = body.message_index
        if (index != len(session.messages) - 2 or session.messages[index]["role"] != "user"
                or session.messages[-1]["role"] != "assistant"
                or session.messages[-1].get("status") != "incomplete"):
            raise HTTPException(422, "只能重新发送当前对话最后一轮未完成的问题。")
        # Keep the session identity and metadata, but remove the failed turn's
        # tool context. Persist a pending question before starting a new stream
        # so an interrupted retry can be recovered without creating a branch.
        prefix = fork_session(session, index)
        changed = deepcopy(session)
        changed.history = prefix.history
        changed.web_history = prefix.web_history
        changed.messages = prefix.messages
        changed.sources = prefix.sources
        changed.pending_question = session.messages[index]["content"]
        changed.interrupted = True
        changed.progress = None
        changed.updated_at = datetime.now(timezone.utc).isoformat()
        app.state.store.save(changed)
        session.__dict__.update(changed.__dict__)
        return session.public()

    @app.post("/api/sessions/{session_id}/clear")
    async def clear_session(session_id: UUID):
        session = get_session(session_id)
        ensure_idle(session)
        changed = deepcopy(session)
        changed.history.clear()
        changed.web_history.clear()
        changed.messages.clear()
        changed.sources.clear()
        changed.pending_question = None
        changed.interrupted = False
        changed.progress = None
        changed.updated_at = datetime.now(timezone.utc).isoformat()
        app.state.store.save(changed)
        session.__dict__.update(changed.__dict__)
        return session.public()

    @app.delete("/api/sessions/{session_id}", status_code=204)
    async def delete_session(session_id: UUID):
        session = get_session(session_id)
        ensure_idle(session)
        app.state.store.delete(session.id)
        del app.state.sessions[session.id]

    @app.post("/api/sessions/{session_id}/cancel", status_code=202)
    async def cancel_session(session_id: UUID):
        session = get_session(session_id)
        flag = app.state.cancellations.get(session.id)
        if flag:
            flag.set()
        task = app.state.active_tasks.get(session.id)
        if task:
            task.cancel()
        return {"requested": session.busy}

    @app.post("/api/sessions/{session_id}/chat")
    async def chat(session_id: UUID, body: ChatRequest):
        session = get_session(session_id)
        ensure_idle(session)
        if not settings.model_api_key.get_secret_value():
            raise ModelError("model_not_configured", "请在设置中填写模型 API Key。", 503)
        before = deepcopy(session)
        progress = Progress()
        session.progress = progress.value
        session.pending_question = body.message
        session.interrupted = False
        session.source_preference = body.source_preference
        session.updated_at = datetime.now(timezone.utc).isoformat()
        if session.title == "新对话":
            session.title = body.message[:32]
        try:
            app.state.store.save(session)
        except SessionStorageError:
            session.__dict__.update(before.__dict__)
            raise
        session.busy = True
        cancellation = asyncio.Event()
        app.state.cancellations[session.id] = cancellation
        released = False

        def release():
            nonlocal released
            # Background cleanup can run after a new request has started.
            # Releasing this request twice must not unlock that newer request.
            if not released:
                released = True
                session.busy = False
                session.interrupted = bool(session.pending_question)
                if session.interrupted:
                    progress.update({"type": "interrupted"})
                app.state.active_tasks.pop(session.id, None)
                app.state.cancellations.pop(session.id, None)
                try:
                    app.state.store.save(session)
                except SessionStorageError:
                    # The durable pending marker remains; do not fabricate success.
                    pass

        async def stream():
            events = app.state.agent.events(session, body.message, body.source_mode)
            app.state.active_tasks[session.id] = asyncio.current_task()
            try:
                if cancellation.is_set():
                    return
                async for event in events:
                    changed = progress.update(event)
                    if event["type"] == "final":
                        event["message"]["progress"] = deepcopy(progress.value)
                        session.pending_question = None
                        session.interrupted = False
                        session.updated_at = datetime.now(timezone.utc).isoformat()
                        try:
                            app.state.store.save(session)
                        except SessionStorageError as exc:
                            session.history = before.history
                            session.web_history = before.web_history
                            session.messages = before.messages
                            session.sources = before.sources
                            session.pending_question = body.message
                            yield "data: " + json.dumps({"type": "error", "error": {"message": str(exc)}}, ensure_ascii=False) + "\n\n"
                            return
                    if changed:
                        event["progress"] = progress.value
                    yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"
            except asyncio.CancelledError:
                # Explicit stop ends the SSE response cleanly; disconnect cancellation
                # still belongs to Starlette's response task group.
                if not cancellation.is_set():
                    raise
            finally:
                await events.aclose()
                release()

        return StreamingResponse(
            stream(), media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
            background=BackgroundTask(release),
        )

    return app
