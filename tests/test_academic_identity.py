import asyncio
import base64
import json

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from fastapi import HTTPException

from app.academic_identity import ID, IdentityLogin, authenticate
from app.academic import UG


@pytest.mark.parametrize("outcome", ["success", "invalid", "challenge"])
def test_identity_login(outcome):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)

    def upstream(request):
        path = request.url.path
        if request.url.host == "fdjwgl.fudan.edu.cn":
            if request.url.params.get("ticket") == "test-ticket":
                return httpx.Response(200, headers={"Set-Cookie": "course=test; Path=/"})
            return httpx.Response(302, headers={"Location": ID + "/login#/login?lck=l&entityId=e"})
        assert request.url.host == "id.fudan.edu.cn"
        if path == "/login":
            return httpx.Response(200)
        if path.endswith("/queryAuthMethods"):
            assert json.loads(request.content) == {"lck": "l", "entityId": "e"}
            return httpx.Response(200, json={"second": outcome == "challenge", "data": [{"moduleCode": "userAndPwd", "authChainCode": "chain"}]})
        if path.endswith("/getJsPublicKey"):
            return httpx.Response(200, json={"data": base64.b64encode(pub).decode()})
        if path.endswith("/authExecute"):
            payload = json.loads(request.content)
            assert key.decrypt(base64.b64decode(payload["authPara"]["password"]), padding.PKCS1v15()) == b"test-password"
            return httpx.Response(200, json={"message": "用户名或密码错误"} if outcome == "invalid" else {"loginToken": "test-token"})
        assert path.endswith("/authnEngine")
        return httpx.Response(200, text=f'<form id="logon" action="{UG}/callback"><input id="ticket" value="test-ticket"></form>')

    login = IdentityLogin(system="undergraduate", username="test-user", password="test-password")
    run = authenticate(login, httpx.MockTransport(upstream))
    if outcome == "success":
        assert [c.name for c in asyncio.run(run).cookies] == ["course"]
    else:
        with pytest.raises(HTTPException) as exc:
            asyncio.run(run)
        assert exc.value.status_code == (403 if outcome == "invalid" else 428)
