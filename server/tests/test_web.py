"""静态资源托管与回退。"""
from dataclasses import replace

import pytest


@pytest.fixture
def settings(settings, tmp_path):
    for name in ("web", "admin"):
        root = tmp_path / name
        (root / "assets").mkdir(parents=True)
        (root / "index.html").write_text(f"<title>{name}</title>")
        (root / "assets" / "index-AbC123.js").write_text(f"// {name}")
    (tmp_path / "web" / "sw.js").write_text("// sw")
    (tmp_path / "secret.txt").write_text("secret")
    return replace(settings, web_dist=tmp_path / "web", admin_dist=tmp_path / "admin")


async def test_pages_and_fallback(http):
    for path, title in {"/": "web", "/oauth/authorize?client_id=x": "web", "/transfer/authorize": "web", "/anything/deep": "web",
                        "/admin": "admin", "/admin/": "admin", "/admin/users/1": "admin", "/administrator": "web"}.items():
        r = await http.get(path)
        assert r.status_code == 200 and f"<title>{title}</title>" in r.text, path
        assert r.headers["cache-control"] == "no-cache"
        assert r.headers["content-type"].startswith("text/html")
        csp = {d.split()[0]: d.split()[1:] for d in r.headers["content-security-policy"].split("; ")}
        assert csp["script-src"] == ["'self'"] and csp["frame-ancestors"] == ["'none'"]
        assert csp["script-src-attr"] == ["'none'"] and csp["base-uri"] == ["'none'"]
        if title == "admin":
            assert csp["connect-src"] == ["'self'"]
        else:
            assert "https:" in csp["connect-src"] and "http:" not in csp["connect-src"]
            assert "http://127.0.0.1:*" in csp["connect-src"]
    assert (await http.head("/")).status_code == 200


async def test_asset_caching(http):
    for path in ("/assets/index-AbC123.js", "/admin/assets/index-AbC123.js"):
        r = await http.get(path)
        assert "immutable" in r.headers["cache-control"] and "javascript" in r.headers["content-type"]
        assert ("admin" in r.text) == path.startswith("/admin")
    r = await http.get("/sw.js")
    assert r.headers["cache-control"] == "no-cache" and r.text == "// sw"
    assert (await http.get("/sw.js", headers={"If-None-Match": r.headers["etag"]})).status_code == 304


async def test_missing_files_are_not_pages(http):
    for path in ("/assets/old-000.js", "/favicon.ico", "/admin/assets/old-000.js", "/assets/none"):
        assert (await http.get(path)).status_code == 404, path


async def test_cannot_leave_dist(http):
    for path in ("/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/admin/..%2f..%2fsecret.txt", "/%00"):
        assert "secret" not in (await http.get(path)).text, path


async def test_api_is_not_swallowed(http):
    for path in ("/api/nope", "/api/v2/nope", "/api", "/.well-known/nope", "/mcp/nope", "/oauth/nope"):
        r = await http.get(path)
        assert r.status_code in (404, 405) and "<title>" not in r.text, path
    assert (await http.post("/api/v2/nope")).status_code == 404
    assert (await http.get("/mcpx")).status_code == 200


async def test_missing_build_is_explained(app, http, tmp_path):
    app.state.settings = replace(app.state.settings, web_dist=tmp_path / "none")
    r = await http.get("/")
    assert r.status_code == 503 and "pnpm build" in r.text
    assert (await http.get("/admin")).status_code == 200
    assert (await http.get("/api/v2/capabilities")).status_code == 200
