"""Read Fudan schedule formats documented by the local DanXi implementation.

Authentication stays in an isolated local university browser session.
Cookies are scoped to fixed academic hosts; verified sessions may be encrypted locally.
"""
from datetime import date, datetime, time, timedelta
from html.parser import HTMLParser
import json
import re
from typing import Literal

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from .schedule import EventInput

UG = "https://fdjwgl.fudan.edu.cn"
PG = "http://yjsxk.fudan.edu.cn"
PG_BACKUP = "http://yjsxktest.fudan.sh.cn"
SLOTS = ["08:00", "08:55", "09:55", "10:50", "11:45", "13:30", "14:25", "15:25", "16:20", "17:15", "18:30", "19:25", "20:20", "21:15", "22:10"]


class Cookie(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    value: SecretStr
    domain: str
    path: str = "/"
    secure: bool = False


class SyncOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    system: Literal["undergraduate", "postgraduate", "postgraduate_backup"]
    semester_start: date | None = None
    remember_login: bool = False


class SyncRequest(SyncOptions):
    cookies: list[Cookie] = Field(max_length=100)


class Node:
    def __init__(self, tag="", attrs=()):
        self.tag, self.attrs, self.children = tag, dict(attrs), []

    @property
    def text(self):
        return " ".join(child.text if isinstance(child, Node) else child for child in self.children).strip()

    def find(self, tag=None, cls=None, id_=None):
        result = []
        for child in self.children:
            if isinstance(child, Node):
                if (tag is None or child.tag == tag) and (cls is None or cls in child.attrs.get("class", "").split()) and (id_ is None or child.attrs.get("id") == id_):
                    result.append(child)
                result.extend(child.find(tag, cls, id_))
        return result


class Document(HTMLParser):
    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.root = Node()
        self.stack = [self.root]
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs)
        self.stack[-1].children.append(node)
        if tag not in {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}:
            self.stack.append(node)

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def semester_info(html: str):
    match = re.search(r"var\s+semesters\s*=\s*JSON\.parse\((.*?)\);", html, re.S)
    if not match:
        raise ValueError("Missing semesters")
    raw = match[1].strip()
    if raw.startswith("'") and raw.endswith("'"):
        raw = raw[1:-1].replace(r'\"', '"').replace(r"\'", "'")
    else:
        raw = json.loads(raw)
    semesters = json.loads(raw)
    options = Document(html).root.find(id_="allSemesters")[0].find("option")
    semester_id = next((item.attrs["value"] for item in options if "selected" in item.attrs), options[0].attrs["value"])
    if not re.fullmatch(r"\d+", semester_id):
        raise ValueError("Invalid semester")
    semester = next(item for item in semesters if str(item["id"]) == semester_id)
    # The upstream semester starts on Sunday; use the following Monday.
    first = date.fromisoformat(semester["startDate"][:10]) + timedelta(days=1)
    return semester_id, first


def course_events(data: dict, first: date, postgraduate=False):
    if first.weekday() != 0:
        raise ValueError("Semester must start on Monday")
    rows = data["results"] if postgraduate else data["studentTableVms"][0]["activities"]
    if not isinstance(rows, list):
        raise ValueError("Invalid courses")
    events = []
    for row in rows:
        day = int(row["XQ"] if postgraduate else row["weekday"])
        start_slot = int(row["KSJCDM"] if postgraduate else row["startUnit"])
        end_slot = int(row.get("JSJCDM", start_slot) if postgraduate else row["endUnit"])
        if not 1 <= day <= 7 or not 1 <= start_slot <= end_slot <= len(SLOTS):
            raise ValueError("Invalid course time")
        if postgraduate:
            weeks = [index + 1 for index, bit in enumerate(row["ZCBH"]) if bit == "1"]
        else:
            weeks = [int(week) - (1 if day == 7 else 0) for week in row["weekIndexes"]]
        for week in weeks:
            if not 0 <= week <= 60:
                raise ValueError("Invalid week")
            on = first + timedelta(weeks=week - 1, days=day - 1)
            start = datetime.combine(on, time.fromisoformat(SLOTS[start_slot - 1]))
            end = datetime.combine(on, time.fromisoformat(SLOTS[end_slot - 1])) + timedelta(minutes=45)
            events.append(EventInput(title=row["KCMC"] if postgraduate else row["courseName"], kind="course", start=start, end=end,
                location=(row.get("JASMC") if postgraduate else row.get("room")) or "",
                teacher=(row.get("JSXM") if postgraduate else "、".join(row.get("teachers", []))) or ""))
    # PG may return one row per slot; retain exact times and deduplicate identical rows.
    return list({item.model_dump_json(): item for item in events}.values())


def exam_events(html: str):
    tables = Document(html).root.find("table", cls="exam-table")
    if not tables:
        raise ValueError("Missing exam table")
    events, pending = [], 0
    for table in tables:
        for row in table.find("tr"):
            cells = [item for item in row.children if isinstance(item, Node) and item.tag == "td"]
            if not cells or "tr-empty" in row.attrs.get("class", "").split():
                continue
            if len(cells) < 4:
                raise ValueError("Invalid exam row")
            time_nodes = cells[0].find(cls="time")
            match = re.search(r"(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s*[~～—–-]\s*(\d{1,2}:\d{2})", time_nodes[0].text if time_nodes else "")
            if not match:
                pending += 1
                continue
            spans = cells[1].find("span")
            if not spans:
                raise ValueError("Missing course name")
            place = cells[0].find("span")
            on, start, end = match.groups()
            events.append(EventInput(title=spans[0].text, kind="exam", start=datetime.fromisoformat(on + "T" + start.zfill(5)),
                end=datetime.fromisoformat(on + "T" + end.zfill(5)), location=" ".join(item.text for item in place), notes=cells[2].text))
    return events, pending


async def fetch_schedule(body: SyncRequest, transport=None):
    base = UG if body.system == "undergraduate" else PG_BACKUP if body.system == "postgraduate_backup" else PG
    host = httpx.URL(base).host
    cookies = httpx.Cookies()
    for cookie in body.cookies:
        domain = cookie.domain.lstrip(".")
        if domain not in {host, "fudan.edu.cn" if host.endswith(".fudan.edu.cn") else "fudan.sh.cn"}:
            continue
        if cookie.secure and base.startswith("http:"):
            continue
        cookies.set(cookie.name, cookie.value.get_secret_value(), domain=cookie.domain, path=cookie.path)
    if not list(cookies.jar):
        raise HTTPException(401, "请先在教务窗口完成登录，再返回同步。")
    async with httpx.AsyncClient(cookies=cookies, timeout=25, follow_redirects=False, trust_env=False, transport=transport) as client:
        async def get(path):
            url = httpx.URL(base + path)
            for _ in range(5):
                response = await client.get(url)
                if not response.is_redirect:
                    break
                redirected = url.join(response.headers.get("location", ""))
                if (redirected.scheme, redirected.host, redirected.port) != (url.scheme, url.host, url.port):
                    raise HTTPException(401, "教务登录已失效，请重新打开登录窗口。")
                url = redirected
            if response.is_redirect or response.status_code in (401, 403):
                raise HTTPException(401, "教务登录已失效，请重新打开登录窗口。")
            response.raise_for_status()
            if len(response.content) > 8_000_000:
                raise ValueError("Oversized upstream response")
            if re.search(r'<input[^>]+type=[\"\x27]password', response.text, re.I):
                raise HTTPException(401, "请先在教务窗口完成登录。")
            return response
        try:
            warnings = []
            if body.system == "undergraduate":
                semester, first = semester_info((await get("/student/for-std/course-table")).text)
                data = (await get(f"/student/for-std/course-table/semester/{semester}/print-data")).json()
                events = course_events(data, first)
                student = str(data["studentTableVms"][0]["id"])
                if not student.isdigit():
                    raise ValueError("Invalid student id")
                exams, pending = exam_events((await get(f"/student/for-std/exam-arrange/info/{student}")).text)
                events.extend(exams)
                if pending:
                    warnings.append(f"有 {pending} 项考试尚无可识别的时间，未放入日历，请查看教务原文。")
            else:
                if body.semester_start is None or body.semester_start.weekday() != 0:
                    raise HTTPException(422, "请选择研究生学期第一周的周一日期。")
                first = body.semester_start
                data = (await get("/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do")).json()
                events = course_events(data, first, postgraduate=True)
                warnings.append("研究生系统本次仅同步课表，考试安排请手动补充。")
            if len(events) > 5000:
                raise ValueError("Too many events")
            # Persist rotations received during the successful, verified request.
            body.cookies = [Cookie(name=c.name, value=c.value, domain=c.domain, path=c.path, secure=c.secure) for c in client.cookies.jar
                            if c.domain.lstrip('.') in {host, "fudan.edu.cn" if host.endswith('.fudan.edu.cn') else "fudan.sh.cn"}]
            return events, {"system": body.system, "semester_start": first.isoformat(), "updated_at": datetime.now().isoformat(), "warnings": warnings}
        except httpx.HTTPError:
            raise HTTPException(502, "暂时无法读取教务系统，请检查校园网络后重试。原有日程已保留。") from None
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            raise HTTPException(502, "教务数据格式无法识别，请确认已登录且课表页面正常。原有日程已保留。") from None
