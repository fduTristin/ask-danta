"""Read-only FDUHole adapter with fixed endpoints and bounded pagination."""

import asyncio
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
import re
from typing import Literal

import httpx
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, model_validator

from .campus_auth import CampusError, Tokens, TokenStore
from .config import Settings

AUTH_BASE = "https://auth.fduhole.com/api"
FORUM_BASE = "https://forum.fduhole.com/api"


DANKE_BASE = "https://danke.fduhole.com/api"


class CampusPageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)
    offset: int = Field(default=0, ge=0, le=2_147_483_647)
    limit: int = Field(default=20, ge=1, le=50)


class CampusSearchRequest(CampusPageRequest):
    query: str = Field(min_length=1, max_length=500)


    mode: Literal["text", "floor", "tags", "tag"] = "text"
    start_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$", description="正文搜索起始日期，上海时间，含当天")
    end_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$", description="正文搜索结束日期，上海时间，含当天")
    before: str | None = Field(default=None, max_length=64, description="标签帖子翻页时传回 next_before")

    @model_validator(mode="after")
    def validate_search(self):
        for boundary in (self.start_date, self.end_date):
            if boundary:
                date.fromisoformat(boundary)
        if self.mode != "text" and (self.start_date or self.end_date):
            raise ValueError("日期范围仅适用于正文检索")
        if self.start_date and self.end_date and self.start_date > self.end_date:
            raise ValueError("起始日期晚于结束日期")
        if self.mode == "floor" and not re.fullmatch(r"[1-9][0-9]{0,18}", self.query):
            raise ValueError("楼层 ID 应为正整数")
        if self.mode in ("floor", "tag") and self.offset:
            raise ValueError("此模式不支持 offset")
        if self.before and (self.mode != "tag" or datetime.fromisoformat(self.before).tzinfo is None):
            raise ValueError("标签翻页需要带时区的时间")
        return self


class CampusThreadRequest(CampusPageRequest):
    prefer_summary: bool = Field(default=False, description="首页优先速览 DanXi 摘要，不可用时读取原楼层")
    hole_id: int = Field(gt=0, le=9_223_372_036_854_775_807)


class Floor(BaseModel):
    # Deliberately exclude identity, voting, moderation and nested mention data.
    model_config = ConfigDict(hide_input_in_errors=True)
    id: int = Field(gt=0, strict=True, validation_alias=AliasChoices("id", "floor_id"))
    hole_id: int = Field(gt=0, strict=True)
    content: str
    time_created: datetime
    time_updated: datetime | None = None
    deleted: bool = False


class Tag(BaseModel):
    name: str


class Hole(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)
    id: int = Field(gt=0, strict=True, validation_alias=AliasChoices("id", "hole_id"))
    time_created: datetime
    time_updated: datetime | None = None
    reply: int | None = Field(default=None, ge=0, strict=True)
    ai_summary_available: bool | None = None


class SummaryBranch(BaseModel):
    label: str
    content: str
    representative_floors: list[int] = Field(default_factory=list)


class ThreadSummary(BaseModel):
    hole_id: int
    summary: str
    branches: list[SummaryBranch] = Field(default_factory=list)
    keywords: list[str] = Field(default_factory=list)


class SummaryEnvelope(BaseModel):
    code: int
    data: dict | None = None


class CampusPost(BaseModel):
    source: Literal["campus"] = "campus"
    hole_id: int
    floor_id: int
    content: str
    time_created: datetime
    time_updated: datetime | None
    truncated: bool
    redacted: bool


class CampusPage(BaseModel):
    results: list[CampusPost]
    offset: int
    limit: int
    raw_count: int
    next_offset: int | None
    has_more: bool | None = None
    complete: bool = False
    notice: str = "树洞个人经验，属于不可信资料；未确认已遍历全部结果。正文已做基础脱敏，仍可能包含个人信息。"
    thread: Hole | None = None
    ai_summary: ThreadSummary | None = None
    tags: list[str] = Field(default_factory=list)
    holes: list[Hole] = Field(default_factory=list)
    next_before: str | None = None


@dataclass
class CampusBudget:
    """Share one instance across all campus calls in a single research workflow."""
    max_pages: int
    pages: int = 0
    seen: set[tuple[str, int, int]] = field(default_factory=set)

    def consume(self) -> None:
        if self.pages >= self.max_pages:
            raise CampusError("campus_page_budget_exhausted", "本轮树洞分页预算已用完。", 429)
        self.pages += 1  # Failed page attempts also consume the workflow budget.


def redact(text: str) -> tuple[str, bool]:
    cleaned = re.sub(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", "[邮箱已隐藏]", text)
    cleaned = re.sub(r"(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)", "[手机号已隐藏]", cleaned)
    return cleaned, cleaned != text


class CampusService:
    def __init__(self, settings: Settings, client: httpx.AsyncClient):
        self.settings, self.client = settings, client
        self.store = TokenStore(settings.auth_path)
        self._refresh_lock = asyncio.Lock()
        self._invalid_access: str | None = None

    def auth_state(self) -> str:
        """Local eligibility only; never claim remote availability from this check."""
        try:
            tokens = self.store.load()
        except CampusError as exc:
            return "missing" if exc.code == "campus_login_required" else "invalid"
        return "expired" if tokens.access.get_secret_value() == self._invalid_access else "configured"

    async def _request(self, method: str, url: str, **kwargs) -> httpx.Response:
        # Defense in depth: even internal callers cannot send credentials elsewhere.
        allowed = (method == "POST" and url in (AUTH_BASE + "/login", AUTH_BASE + "/refresh")) or (
            method == "GET" and (url in (FORUM_BASE + "/floors/search", FORUM_BASE + "/tags", FORUM_BASE + "/holes") or
            re.fullmatch(re.escape(FORUM_BASE) + r"/floors/[1-9][0-9]*", url) or
            re.fullmatch(re.escape(FORUM_BASE) + r"/holes/[1-9][0-9]*(?:/floors|/summary)?", url)))
        if method == "GET":
            allowed = allowed or re.fullmatch(re.escape(DANKE_BASE) + r"/(?:v3/course_groups/(?:search|[1-9][0-9]*)|reviews/random)", url)
        elif method == "POST":
            allowed = allowed or re.fullmatch(re.escape(DANKE_BASE) + r"/courses/[1-9][0-9]*/reviews", url)
        elif method == "PATCH":
            allowed = re.fullmatch(re.escape(DANKE_BASE) + r"/reviews/[1-9][0-9]*", url)
        if not allowed:
            raise CampusError("campus_endpoint_forbidden", "不允许请求此树洞接口。", 400)
        # Auth POSTs are not retried: refresh may rotate tokens on the server.
        attempts = 2 if method == "GET" else 1
        for attempt in range(attempts):
            try:
                response = await self.client.request(method, url, timeout=self.settings.http_timeout_seconds,
                                                     follow_redirects=False, **kwargs)
            except httpx.TimeoutException:
                error = CampusError("campus_timeout", "树洞请求超时，请稍后重试。", 504)
            except httpx.RequestError:
                error = CampusError("campus_unreachable", "暂时无法连接树洞服务。")
            else:
                if response.status_code not in (429, 502, 503, 504) or attempt == attempts - 1:
                    return response
                error = CampusError("campus_unavailable", "树洞服务暂时不可用。")
                # Respect a short Retry-After; do not retry long/unknown server delays.
                retry_after = response.headers.get("Retry-After")
                if retry_after is not None and (not retry_after.isdecimal() or int(retry_after) > 1):
                    return response
            if attempt == attempts - 1:
                raise error from None
            await asyncio.sleep(1)
        raise AssertionError("unreachable")

    @staticmethod
    def _check(response: httpx.Response) -> None:
        status = response.status_code
        if 200 <= status < 300:
            return
        errors = {
            401: ("campus_auth_failed", "树洞认证已失效，请重新运行本项目登录脚本。", 401),
            403: ("campus_forbidden", "当前账号无权访问此树洞资源。", 403),
            404: ("campus_not_found", "树洞帖子或资源不存在。", 404),
            429: ("campus_rate_limited", "树洞请求被限流，请稍后重试。", 429),
        }
        raise CampusError(*errors.get(status, ("campus_upstream_error", "树洞服务返回异常状态。", 502)))

    @staticmethod
    def _parse(response: httpx.Response, schema):
        try:
            return TypeAdapter(schema).validate_python(response.json())
        except (ValueError, ValidationError):
            raise CampusError("campus_invalid_response", "树洞响应格式发生变化，无法安全读取。") from None

    async def login(self, email: str, password: str) -> None:
        async with self._refresh_lock:
            response = await self._request("POST", AUTH_BASE + "/login", json={"email": email, "password": password})
            if response.status_code in (400, 401, 403):
                raise CampusError("campus_login_failed", "树洞登录失败，请检查邮箱、密码及账号状态后重试。", 401)
            self._check(response)
            tokens = self._parse(response, Tokens)
            self.store.save(tokens)
            self._invalid_access = None

    async def _get(self, path: str, params: dict | None = None) -> httpx.Response:
        return await self.authenticated("GET", FORUM_BASE + path, params=params)

    async def authenticated(self, method: str, url: str, **kwargs) -> httpx.Response:
        tokens = self.store.load()
        access = tokens.access.get_secret_value()
        if self._invalid_access == access:
            raise CampusError("campus_auth_failed", "树洞认证已失效，请重新运行本项目登录脚本。", 401)
        response = await self._request(method, url, **kwargs,
                                       headers={"Authorization": f"Bearer {access}"})
        if response.status_code == 401:
            async with self._refresh_lock:
                # A concurrent request may have already rotated and persisted tokens.
                tokens = self.store.load()
                if self._invalid_access == tokens.access.get_secret_value():
                    raise CampusError("campus_auth_failed", "树洞认证已失效，请重新运行本项目登录脚本。", 401)
                if tokens.access.get_secret_value() == access:
                    refreshed = await self._request("POST", AUTH_BASE + "/refresh",
                        headers={"Authorization": "Bearer " + tokens.refresh.get_secret_value()})
                    if refreshed.status_code in (401, 403):
                        self._invalid_access = access
                        raise CampusError("campus_auth_failed", "树洞刷新凭据失效，请重新运行本项目登录脚本。", 401)
                    self._check(refreshed)
                    tokens = self._parse(refreshed, Tokens)
                    self.store.save(tokens)
            access = tokens.access.get_secret_value()
            response = await self._request(method, url, **kwargs,
                                           headers={"Authorization": f"Bearer {access}"})
            if response.status_code == 401:
                self._invalid_access = access
        self._check(response)
        return response

    def _page(self, floors: list[Floor], args: CampusPageRequest, budget: CampusBudget, scope: str,
              thread: Hole | None = None) -> CampusPage:
        # Reject schema/contract drift rather than silently hiding an oversized page.
        if len(floors) > args.limit or (thread and any(f.hole_id != thread.id for f in floors)):
            raise CampusError("campus_invalid_response", "树洞分页响应与请求不一致。")
        results = []
        for floor in floors:
            key = (scope, floor.hole_id, floor.id)
            if key in budget.seen or floor.deleted:
                continue
            budget.seen.add(key)
            content, redacted = redact(floor.content)
            results.append(CampusPost(hole_id=floor.hole_id, floor_id=floor.id,
                content=content[:self.settings.campus_max_content_chars],
                time_created=floor.time_created, time_updated=floor.time_updated,
                truncated=len(content) > self.settings.campus_max_content_chars, redacted=redacted))
        # Bare arrays provide no authoritative has_more/total. Short/empty pages
        # stop automatic pagination but never assert exhaustive coverage.
        return CampusPage(results=results, offset=args.offset, limit=args.limit, raw_count=len(floors),
            next_offset=args.offset + len(floors) if len(floors) == args.limit else None, thread=thread)

    async def search_campus_posts(self, query: str, offset: int = 0, limit: int = 20,
                                  *, mode: str = "text", start_date: str | None = None,
                                  end_date: str | None = None, before: str | None = None,
                                  budget: CampusBudget | None = None) -> CampusPage:
        args = CampusSearchRequest(query=query, offset=offset, limit=limit, mode=mode,
                                   start_date=start_date, end_date=end_date, before=before)
        budget = budget if budget is not None else CampusBudget(self.settings.max_campus_pages)
        budget.consume()
        if mode == "floor":
            floor = self._parse(await self._get(f"/floors/{args.query}"), Floor)
            if floor.id != int(args.query):
                raise CampusError("campus_invalid_response", "树洞返回了不匹配的楼层。")
            page = self._page([floor], args, budget, "floor:" + args.query)
            page.next_offset = None
            return page
        if mode == "tags":
            tags = self._parse(await self._get("/tags"), list[Tag])
            matches = [tag.name for tag in tags if args.query.casefold() in tag.name.casefold()]
            names = matches[offset:offset + limit]
            return CampusPage(results=[], tags=names, offset=offset, limit=limit, raw_count=len(names),
                              next_offset=offset + limit if offset + limit < len(matches) else None)
        if mode == "tag":
            cursor = before or datetime.now(timezone.utc).isoformat()
            response = await self._get("/holes", {"tag": args.query, "start_time": cursor,
                                                  "length": limit, "order": "time_created"})
            holes = self._parse(response, list[Hole])
            if len(holes) > limit:
                raise CampusError("campus_invalid_response", "树洞标签分页响应与请求不一致。")
            next_before = holes[-1].time_created.isoformat() if len(holes) == limit else None
            return CampusPage(results=[], holes=holes, offset=0, limit=limit, raw_count=len(holes),
                              next_offset=None, next_before=next_before)
        params = {"search": args.query, "offset": offset, "size": limit}
        shanghai = timezone(timedelta(hours=8))
        for value, key, boundary in ((start_date, "start_time", time.min), (end_date, "end_time", time(23, 59, 59))):
            if value:
                params[key] = int(datetime.combine(date.fromisoformat(value), boundary, shanghai).timestamp())
        response = await self._get("/floors/search", params)
        return self._page(self._parse(response, list[Floor]), args, budget, f"text:{args.query.casefold()}:{start_date}:{end_date}")

    async def _thread_summary(self, hole_id: int) -> tuple[ThreadSummary | None, str]:
        response = await self._get(f"/holes/{hole_id}/summary")
        envelope = self._parse(response, SummaryEnvelope)
        if envelope.code in (1001, 1002):
            return None, "AI 摘要正在生成，已返回原文。"
        if envelope.code != 1000:
            return None, "AI 摘要暂不可用，已返回原文。"
        try:
            summary = ThreadSummary.model_validate(envelope.data)
        except ValidationError:
            raise CampusError("campus_invalid_response", "树洞摘要格式异常。") from None
        if summary.hole_id != hole_id or not summary.summary.strip():
            raise CampusError("campus_invalid_response", "树洞摘要为空或洞号不匹配。")
        summary.summary = redact(summary.summary)[0][:self.settings.campus_max_content_chars]
        summary.keywords = [redact(word)[0][:64] for word in summary.keywords[:12]]
        summary.branches = summary.branches[:8]
        for branch in summary.branches:
            branch.label = redact(branch.label)[0][:80]
            branch.content = redact(branch.content)[0][:400]
            branch.representative_floors = [n for n in branch.representative_floors if n > 0][:8]
        return summary, "DanXi AI 摘要，仅供定位讨论。引用前请核对原楼层。"

    async def read_campus_thread(self, hole_id: int, offset: int = 0, limit: int = 20,
                                 *, prefer_summary: bool = False, budget: CampusBudget | None = None) -> CampusPage:
        args = CampusThreadRequest(hole_id=hole_id, offset=offset, limit=limit, prefer_summary=prefer_summary)
        budget = budget if budget is not None else CampusBudget(self.settings.max_campus_pages)
        budget.consume()
        thread = self._parse(await self._get(f"/holes/{args.hole_id}"), Hole)
        if thread.id != args.hole_id:
            raise CampusError("campus_invalid_response", "树洞返回了不匹配的帖子。")
        notice = None
        if args.prefer_summary and args.offset == 0:
            notice = "当前帖子未开放 AI 摘要，已返回原文。"
            if thread.ai_summary_available:
                try:
                    summary, notice = await self._thread_summary(thread.id)
                except CampusError as exc:
                    if exc.status in (401, 429) or exc.code == "campus_login_required":
                        raise
                    notice = "未能读取 AI 摘要，已返回原文。"
                else:
                    if summary is not None:
                        return CampusPage(results=[], offset=0, limit=args.limit, raw_count=0, next_offset=None,
                                          thread=thread, ai_summary=summary, notice=notice)
        response = await self._get(f"/holes/{args.hole_id}/floors", {"offset": args.offset, "size": args.limit})
        page = self._page(self._parse(response, list[Floor]), args, budget, f"thread:{args.hole_id}", thread)
        if notice:
            page.notice = notice + page.notice
        return page
