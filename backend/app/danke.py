"""DanXi course groups, offerings and reviews. Only the UI exposes publication."""
from typing import Annotated, TypeVar

from fastapi import APIRouter, Path, Query, Request
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator

from .campus import CampusService, DANKE_BASE, redact
from .campus_auth import CampusError


class Rank(BaseModel):
    overall: int = Field(ge=1, le=5)
    content: int = Field(ge=1, le=5)
    workload: int = Field(ge=1, le=5)
    assessment: int = Field(ge=1, le=5)


class ReviewInput(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    title: str = Field(min_length=1, max_length=300)
    content: str = Field(min_length=1, max_length=30000)
    rank: Rank


class VoteInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    upvote: bool


class VoteResult(BaseModel):
    id: int
    remark: int
    vote: int = Field(ge=-1, le=1)


class Review(BaseModel):
    id: int
    remark: int = 0
    vote: int = Field(default=0, ge=-1, le=1)
    title: str | None = None
    content: str | None = None
    rank: Rank | None = None
    time_created: str | None = Field(default=None, validation_alias=AliasChoices("time_created", "timeCreated"))
    deleted: bool | None = False


class Offering(BaseModel):
    id: int
    name: str | None = None
    teachers: str | None = None
    year: int | None = None
    semester: int | None = None
    review_list: list[Review] = Field(default_factory=list)


    @field_validator("review_list", mode="before")
    @classmethod
    def empty_reviews(cls, value):
        return [] if value is None else value


class RandomReview(Review):
    group_id: int
    course: Offering


class GroupSummary(BaseModel):
    id: int
    name: str
    code: str | None = None
    department: str | None = None
    review_count: int | None = None


class Group(GroupSummary):
    course_list: list[Offering]


class Groups(BaseModel):
    items: list[GroupSummary]


class GroupSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    query: str = Field(min_length=1, max_length=160)
    page: int = Field(default=1, ge=1)


class ReviewRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    group_id: int = Field(gt=0)
    teacher: str = Field(default="", max_length=100)
    offset: int = Field(default=0, ge=0)


ResponseModel = TypeVar("ResponseModel", bound=BaseModel)


async def fetch(campus: CampusService, method: str, path: str, model: type[ResponseModel], **kwargs) -> ResponseModel:
    try:
        response = await campus.authenticated(method, DANKE_BASE + path, **kwargs)
    except CampusError as exc:
        if exc.code in {"campus_timeout", "campus_unreachable", "campus_forbidden", "campus_rate_limited",
                        "campus_not_found", "campus_upstream_error"}:
            raise CampusError(exc.code.replace("campus_", "danke_"), exc.message.replace("树洞", "蛋壳"), exc.status) from None
        raise
    try:
        return model.model_validate(response.json())
    except ValueError:
        raise CampusError("danke_invalid_response", "蛋壳返回的数据格式异常。") from None


async def search(campus: CampusService, query: str, page: int) -> Groups:
    return await fetch(campus, "GET", "/v3/course_groups/search", Groups,
                       params={"query": query, "page": page, "page_size": 12})


async def detail(campus: CampusService, group_id: int) -> Group:
    group = await fetch(campus, "GET", f"/v3/course_groups/{group_id}", Group)
    if group.id != group_id:
        raise CampusError("danke_invalid_response", "蛋壳返回的课程与请求不符。")
    for course in group.course_list:
        course.review_list = [review for review in course.review_list if not review.deleted]
    return group


def evidence(group: Group, args: ReviewRead, max_chars: int) -> dict:
    matches = [(course, review) for course in group.course_list
               if args.teacher.strip() in (course.teachers or "")
               for review in course.review_list]
    results = []
    for course, review in matches[args.offset:args.offset + 8]:
        content, masked = redact(review.content or "")
        title, title_masked = redact(review.title or "课程评价")
        season = {1: "秋季", 2: "寒假", 3: "春季", 4: "暑假"}.get(course.semester, "学期未知")
        if review.rank:
            rank = review.rank
            difficulty = ("非常容易", "容易", "中等", "较难", "硬核")[rank.content - 1]
            workload = ("非常小", "较小", "中等", "较大", "非常大")[rank.workload - 1]
            assessment = ("非常严格", "严格", "中等", "宽松", "非常宽松")[rank.assessment - 1]
            content = f"总体评价 {rank.overall}/5，课程风格{difficulty}，工作量{workload}，考核{assessment}。\n{content}"
        results.append({"source": "campus", "review_id": review.id,
                        "title": f"蛋壳 · {group.name} · {course.teachers or '教师未知'} · {course.year or '未知'} 学年{season} · {title[:120]}",
                        "snippet": content[:max_chars], "published_at": review.time_created,
                        "overall": review.rank.overall if review.rank else None,
                        "redacted": masked or title_masked, "truncated": len(content) > max_chars, "is_mock": False})
    end = args.offset + len(results)
    return {"results": results, "next_offset": end if end < len(matches) else None}


router = APIRouter(prefix="/api/danke")
PositiveId = Annotated[int, Path(gt=0)]


@router.get("/random")
async def random_review(request: Request) -> RandomReview:
    review = await fetch(request.app.state.campus, "GET", "/reviews/random", RandomReview)
    if review.deleted:
        raise CampusError("danke_deleted", "这条课评已删除，请换一条。", 404)
    return review


@router.get("/groups")
async def groups(request: Request, query: str = Query(min_length=1, max_length=160), page: int = Query(1, ge=1)) -> Groups:
    return await search(request.app.state.campus, query.strip(), page)


@router.get("/groups/{group_id}")
async def group_detail(request: Request, group_id: PositiveId) -> Group:
    return await detail(request.app.state.campus, group_id)


@router.post("/courses/{course_id}/reviews", status_code=201)
async def publish(request: Request, course_id: PositiveId, body: ReviewInput) -> Review:
    return await fetch(request.app.state.campus, "POST", f"/courses/{course_id}/reviews", Review,
                       json=body.model_dump())


@router.patch("/reviews/{review_id}/vote")
async def vote(request: Request, review_id: PositiveId, body: VoteInput) -> VoteResult:
    result = await fetch(request.app.state.campus, "PATCH", f"/reviews/{review_id}", VoteResult,
                         json=body.model_dump())
    if result.id != review_id:
        raise CampusError("danke_invalid_response", "蛋壳返回的投票记录与课评不符。")
    return result
