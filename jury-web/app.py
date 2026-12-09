import asyncio
import time
import ipaddress
from collections import OrderedDict
from contextlib import asynccontextmanager
from dataclasses import replace
import httpx
from pathlib import Path
from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, HTMLResponse, PlainTextResponse, Response
from .config import Settings, REVIEW_VERSION
from . import __version__
from .models import ReviewRequest, RegistrationRequest
from .portal import PORTAL, SETUP, SECURITY_HEADERS, HTML_HEADERS
from .provider import Discovery, Google, Backup
from .quality import evaluate
from .service import Runner
from .store import Store, ServiceError


class BoundedBody:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = dict(scope["headers"])
        if headers.get(b"content-encoding", b"identity").lower() != b"identity":
            return await JSONResponse({"error": "compressed_body_not_supported"}, 415)(scope, receive, send)
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body.extend(message.get("body", b""))
            if len(body) > 32768:
                return await JSONResponse({"error": "body_too_large"}, 413)(scope, receive, send)
            if not message.get("more_body", False):
                break
        async def replay():
            return {"type": "http.request", "body": bytes(body), "more_body": False}
        await self.app(scope, replay, send)


def create_app(settings, provider=None):
    store = Store(settings)
    clients = OrderedDict()
    signup_attempts = OrderedDict()

    @asynccontextmanager
    async def lifespan(app):
        async with httpx.AsyncClient(follow_redirects=False, trust_env=False) as client:
            primary = Google(settings, client) if settings.provider == "google" else Discovery(settings, client)
            backups = [Discovery(replace(settings, model=model), client) for model in settings.backup_models]
            routed = Backup(settings, primary, backups[0], store, backups[1:])
            runner = Runner(store, provider or routed)
            await runner.start()
            try:
                yield
            finally:
                await runner.stop()

    app = FastAPI(title="Covenant Jury Guide", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store = store
    app.add_middleware(BoundedBody)

    @app.exception_handler(ServiceError)
    async def service_error(request, error):
        return JSONResponse({"error": error.code}, error.status)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, error):
        return JSONResponse({"error": "invalid_request", "message": "Check field types and documented limits."}, 422)

    async def customer(request: Request):
        header = request.headers.get("authorization", "")
        if not header.startswith("Bearer ") or len(header) > 256:
            raise ServiceError("unauthorized", 401)
        identity = await asyncio.to_thread(store.authenticate, header[7:])
        now = time.monotonic()
        count, start = clients.get(identity, (0, now))
        if now-start >= 1:
            count, start = 0, now
        if count >= 10:
            raise ServiceError("customer_request_rate_limit", 429)
        clients[identity] = (count+1, start)
        clients.move_to_end(identity)
        if len(clients) > 10000:
            clients.popitem(last=False)
        return identity

    @app.get("/health")
    async def health():
        return JSONResponse({"status": "ok", "accepting_reviews": settings.accept_reviews},
                            headers={"Cache-Control": "no-store"})

    @app.get("/")
    async def overview(request: Request):
        if 'text/html' in request.headers.get('accept','').lower():
            return HTMLResponse(PORTAL, headers={**HTML_HEADERS, 'Vary': 'Accept'})
        return JSONResponse({"service":"Covenant Jury Guide", "access":"Free with individual service keys and usage limits",
                "reviews":"POST /v1/reviews", "default":"Three local checks; no AI call",
                "optional_ai":"Owner keys only: request deep_review=true; all three local checks must pass",
                "source":"https://github.com/DrDanielGrace/POA-Mining",
                "signup":"/start", "agent_instructions":"/skill.md",
                "status":"Limited public local checks; no reward or jury-score guarantee"},
                headers={'Vary': 'Accept'})

    @app.get('/start')
    async def start():
        return HTMLResponse(PORTAL,headers=HTML_HEADERS)

    @app.get('/skill.md')
    async def agent_instructions():
        return PlainTextResponse(SETUP+'\nCanonical service URL: '+settings.public_url+'\n',headers={'Cache-Control':'no-store'})

    @app.get('/status')
    async def status():
        return JSONResponse({'version':__version__, 'review_version':REVIEW_VERSION,
                'idea_history_enabled':True,'own_draft_form_enabled':True,
                'local_reviews_enabled':settings.accept_reviews,
                'signup_enabled':settings.signup_enabled and settings.free_service and settings.accept_reviews,
                'public_key_scope':'local_checks_only','public_deep_review':False,
                'marketing_posting_enabled':False,'new_keys_per_day':settings.signup_daily_limit or None,
                'new_keys_per_ip_per_day':settings.signup_ip_limit or None,
                'public_account_limit':settings.public_account_limit or None,
                'signup_requests_per_ip_per_minute':60,
                'reviews_per_key_per_day':settings.free_reviews_per_day},
                headers={'Cache-Control':'no-store'})

    @app.post('/v1/register',status_code=201)
    async def register(payload: RegistrationRequest, request: Request):
        origin=request.headers.get('origin')
        allowed_origins={value.rstrip('/') for value in (settings.public_url,*settings.signup_origins)}
        if origin and origin.rstrip('/') not in allowed_origins:
            raise ServiceError('signup_origin_rejected',403)
        peer=request.client.host if request.client else 'unknown'
        ip=peer
        if settings.trusted_proxy_cidr:
            try:
                trusted=ipaddress.ip_address(peer) in ipaddress.ip_network(settings.trusted_proxy_cidr)
                forwarded=request.headers.get('x-forwarded-for','')
                if trusted and len(forwarded)<=128:
                    ip=str(ipaddress.ip_address(forwarded.split(',')[0].strip()))
            except ValueError:
                pass
        now=time.monotonic()
        count,since=signup_attempts.get(ip,(0,now))
        if now-since>=60:count,since=0,now
        if count>=60:
            raise ServiceError('signup_request_rate_limit',429)
        signup_attempts[ip]=(count+1,since)
        signup_attempts.move_to_end(ip)
        if len(signup_attempts)>10000:signup_attempts.popitem(last=False)
        identity,key=await asyncio.to_thread(store.register,ip,payload.source)
        return JSONResponse({'customer_id':identity,'service_key':key,'scope':'local_checks_only',
            'deep_review_enabled':False,'save_key_now':True,
            'reviews_per_day':settings.free_reviews_per_day},status_code=201,headers={'Cache-Control':'no-store','Pragma':'no-cache','Referrer-Policy':'no-referrer'})

    @app.get("/v1/balance")
    async def balance(identity=Depends(customer)):
        return await asyncio.to_thread(store.balance, identity)

    @app.post("/v1/reviews", status_code=202)
    async def review(payload: ReviewRequest, identity=Depends(customer)):
        if not settings.accept_reviews:
            raise ServiceError("reviews_not_enabled", 503)
        checks = evaluate(payload)
        job, created = await asyncio.to_thread(store.create_job, identity, payload.model_dump(), checks["ready_for_ai"] and payload.deep_review)
        return JSONResponse({"id": job, "created": created, "status_url": "/v1/reviews/" + job,
                "price": "Free, subject to usage limits." if settings.free_service else "One prepaid review credit per completed report, including local-only reports."},
                status_code=202, headers={"Cache-Control": "no-store"})

    @app.get("/v1/reviews/{job}")
    async def result(job: str, identity=Depends(customer)):
        return JSONResponse(await asyncio.to_thread(store.result, identity, job),
                            headers={"Cache-Control": "no-store"})

    _STATIC = Path(__file__).resolve().parent / "static"
    _ASSETS = {
        "/assets/cg-shell.css": "text/css; charset=utf-8",
        "/assets/cg-shell.js": "application/javascript; charset=utf-8",
        "/assets/jury.css": "text/css; charset=utf-8",
        "/assets/jury.js": "application/javascript; charset=utf-8",
        "/assets/creative-grace-script.svg": "image/svg+xml",
        "/favicon.svg": "image/svg+xml",
    }

    def _asset_handler(path, ct):
        async def handler():
            f = _STATIC / path.lstrip("/")
            if not f.is_file():
                return JSONResponse({"error": "not_found"}, 404)
            return Response(f.read_bytes(), media_type=ct,
                            headers={"Cache-Control": "public, max-age=2592000"})
        return handler

    for _p, _ct in _ASSETS.items():
        app.add_api_route(_p, _asset_handler(_p, _ct), methods=["GET"])

    return app


def factory():
    return create_app(Settings.from_env())
