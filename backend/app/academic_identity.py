"""Fudan ID password authentication for the timetable services used by DanXi."""
import base64
from urllib.parse import parse_qs, urlsplit

import httpx
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from fastapi import HTTPException
from pydantic import Field, SecretStr

from .academic import Cookie, Document, PG, PG_BACKUP, SyncOptions, SyncRequest, UG

ID = "https://id.fudan.edu.cn"
UG_PATH = "/student/for-std/course-table"
PG_PATH = "/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do"


class IdentityLogin(SyncOptions):
    username: str = Field(min_length=1, max_length=128)
    password: SecretStr = Field(min_length=1, max_length=512)


async def authenticate(login: IdentityLogin, transport=None) -> SyncRequest:
    base = {"undergraduate": UG, "postgraduate": PG, "postgraduate_backup": PG_BACKUP}[login.system]
    target = httpx.URL(base + (UG_PATH if base == UG else PG_PATH))
    allowed = {base, ID, "https://uis.fudan.edu.cn", base.replace("http:", "https:")}

    async with httpx.AsyncClient(transport=transport, timeout=15, trust_env=False) as client:
        async def navigate(url):
            for _ in range(12):
                if str(url.copy_with(path="/", query=None, fragment=None)).rstrip("/") not in allowed:
                    raise HTTPException(428, "请在学校窗口完成身份验证。")
                response = await client.get(url)
                if not response.is_redirect:
                    response.raise_for_status()
                    return response
                url = url.join(response.headers["location"])
            raise HTTPException(428, "请在学校窗口完成身份验证。")

        def ticket(html):
            doc = Document(html).root
            forms, tickets = doc.find(id_="logon"), doc.find(id_="ticket")
            if not forms or not tickets:
                return None
            dest = httpx.URL(forms[0].attrs["action"])
            if dest.host != target.host or dest.scheme not in {target.scheme, "https"}:
                raise HTTPException(428, "请在学校窗口完成身份验证。")
            return dest.copy_merge_params({"ticket": tickets[0].attrs["value"]})

        async def post(path, **kwargs):
            response = await client.post(ID + path, **kwargs)
            response.raise_for_status()
            return response

        try:
            page = await navigate(target)
            if page.url.host == "id.fudan.edu.cn":
                dest = ticket(page.text)
                if dest is None:
                    params = parse_qs(urlsplit(page.url.fragment).query)
                    if not all(params.get(k) for k in ("lck", "entityId")):
                        raise HTTPException(428, "请在学校窗口完成身份验证。")
                    context = {k: params[k][0] for k in ("lck", "entityId")}
                    methods = (await post("/idp/authn/queryAuthMethods", json=context)).json()
                    chain = next((m.get("authChainCode") for m in methods.get("data") or [] if isinstance(m, dict) and m.get("moduleCode") == "userAndPwd"), None)
                    if methods.get("second") or not chain:
                        raise HTTPException(428, "请在学校窗口完成增强认证。")
                    key_data = (await post("/idp/authn/getJsPublicKey")).json()["data"]
                    key = serialization.load_der_public_key(base64.b64decode(key_data))
                    if not isinstance(key, rsa.RSAPublicKey):
                        raise ValueError("Invalid public key")
                    ciphertext = key.encrypt(login.password.get_secret_value().encode(), padding.PKCS1v15())
                    result = (await post("/idp/authn/authExecute", json={
                        **context, "authModuleCode": "userAndPwd", "authChainCode": chain, "requestType": "chain_type",
                        "authPara": {"loginName": login.username, "password": base64.b64encode(ciphertext).decode(), "verifyCode": ""},
                    })).json()
                    if "用户名或密码错误" in (result.get("message") or ""):
                        raise HTTPException(403, "学号或密码错误。")
                    if not result.get("loginToken"):
                        raise HTTPException(428, "请在学校窗口完成身份验证。")
                    page = await post("/idp/authCenter/authnEngine", data={"loginToken": result["loginToken"]})
                    dest = ticket(page.text)
                if dest:
                    page = await navigate(dest)
            if page.url.host != target.host:
                raise HTTPException(428, "请在学校窗口完成身份验证。")
            domains = {target.host, "fudan.edu.cn" if target.host.endswith(".edu.cn") else "fudan.sh.cn"}
            cookies = [Cookie(name=c.name, value=c.value, path=c.path, domain=c.domain, secure=c.secure)
                       for c in client.cookies.jar if c.domain.lstrip(".") in domains]
            if not cookies:
                raise HTTPException(428, "请在学校窗口完成身份验证。")
            return SyncRequest(**login.model_dump(exclude={"username", "password"}), cookies=cookies)
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            raise HTTPException(502, "无法读取学校认证服务。") from None
