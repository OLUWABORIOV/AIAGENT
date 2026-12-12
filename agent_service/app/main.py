# app/main.py
import asyncio
import json
import uuid
import logging
from datetime import datetime, timezone
from contextlib import asynccontextmanager
#API IMPORT
from fastapi import FastAPI, HTTPException, Depends, Request
from fastapi.security import APIKeyHeader
from fastapi.middleware.cors import CORSMiddleware
import redis.asyncio as aioredis
from arq import create_pool
from arq.connections import RedisSettings

from app.agent import transcribe_audio
from app.config import settings
from app.middleware import AccessLogMiddleware, RequestIDMiddleware, global_exception_handler
from app.schemas import (
    AgentRequest,
    JobResponse,
    JobResult,
    JobStatus,
    TranscribeRequest,
    TranscribeResponse,
)

logger = logging.getLogger(__name__)

# ── Lifespan: connect Redis pool on startup ───────────────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.redis = await aioredis.from_url(settings.redis_url, decode_responses=True)
    app.state.arq   = await create_pool(RedisSettings.from_dsn(settings.redis_url))
    logger.info("Redis connected")

    inline_worker = None
    inline_worker_task = None
    if settings.run_inline_worker:
        # Single-service deployment mode (e.g. a free Render web service).
        # The worker shares this event loop; it is still an async arq worker.
        from arq.worker import Worker
        from app.worker import WorkerSettings

        inline_worker = Worker(
            functions=WorkerSettings.functions,
            redis_settings=WorkerSettings.redis_settings,
            max_jobs=WorkerSettings.max_jobs,
            job_timeout=WorkerSettings.job_timeout,
            keep_result=WorkerSettings.keep_result,
            handle_signals=False,
        )
        inline_worker_task = asyncio.create_task(
            inline_worker.async_run(), name="inline-arq-worker"
        )

        def _log_worker_failure(task: asyncio.Task) -> None:
            if task.cancelled():
                return
            error = task.exception()
            if error:
                logger.error(
                    "inline_worker_crashed",
                    exc_info=(type(error), error, error.__traceback__),
                )

        inline_worker_task.add_done_callback(_log_worker_failure)
        logger.info("Inline arq worker started")

    try:
        yield
    finally:
        if inline_worker_task:
            inline_worker_task.cancel()
            try:
                await inline_worker_task
            except asyncio.CancelledError:
                pass
        if inline_worker:
            try:
                await inline_worker.close()
            except Exception:
                logger.exception("inline_worker_shutdown_failed")
        await app.state.redis.close()
        await app.state.arq.close()

# ── App python hello.py
app = FastAPI(
    title=settings.api_title,
    version=settings.api_version,
    lifespan=lifespan,
)

app.add_middleware(AccessLogMiddleware)
app.add_middleware(RequestIDMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_exception_handler(Exception, global_exception_handler)

# ── Auth ──────────────────────────────────────────────────────────────────────
api_key_header = APIKeyHeader(name=settings.api_key_header, auto_error=False)

async def require_api_key(key: str = Depends(api_key_header)):
    if not settings.api_keys or key not in settings.api_keys:
        raise HTTPException(status_code=401, detail="Invalid or missing API key")
    return key

# ── Rate limit: max concurrent jobs per user ──────────────────────────────────
async def check_user_job_limit(user_id: str, redis: aioredis.Redis):
    count = await redis.get(f"user_jobs:{user_id}")
    if count and int(count) >= settings.max_jobs_per_user:
        raise HTTPException(
            status_code=429,
            detail=f"Max {settings.max_jobs_per_user} concurrent jobs per user",
        )
    await redis.incr(f"user_jobs:{user_id}")
    await redis.expire(f"user_jobs:{user_id}", settings.job_timeout_secs)

# ── Routes ────────────────────────────────────────────────────────────────────
@app.get("/health")
async def health(request: Request):
    try:
        await request.app.state.redis.ping()
        redis_status = "ok"
    except Exception:
        redis_status = "unavailable"
    return {
        "status": "ok" if redis_status == "ok" else "degraded",
        "version": settings.api_version,
        "redis": redis_status,
    }

@app.post("/v1/agent/run", response_model=JobResponse, status_code=202)
async def submit_job(
    request: Request,
    body: AgentRequest,
    _key: str = Depends(require_api_key),
):
    redis = request.app.state.redis
    arq   = request.app.state.arq

    await check_user_job_limit(body.user_id, redis)

    job_id = str(uuid.uuid4())
    now    = datetime.now(timezone.utc)

    # Store initial state
    await redis.set(
        f"job:{job_id}",
        json.dumps({
            "job_id": job_id,
            "status": JobStatus.QUEUED,
            "created_at": now.isoformat(),
            "user_id": body.user_id,
        }),
        ex=settings.job_ttl_secs,
    )

    # Enqueue the job. If enqueueing fails, roll back the slot and record so a
    # transient Redis/arq error doesn't permanently consume the user's quota.
    audio_payload = body.audio.model_dump() if body.audio else None
    try:
        enqueue_kwargs = {
            "job_id": job_id,
            "question": body.question,
            "user_id": body.user_id,
            "documents": body.documents,
            "_job_id": job_id,
            "_job_try": 1,
        }
        if audio_payload is not None:
            enqueue_kwargs["audio"] = audio_payload
        await arq.enqueue_job("run_agent_job", **enqueue_kwargs)
    except Exception:
        await redis.delete(f"job:{job_id}")
        await redis.decr(f"user_jobs:{body.user_id}")
        raise

    logger.info("job_queued", extra={"job_id": job_id, "user_id": body.user_id})

    return JobResponse(
        job_id=job_id,
        status=JobStatus.QUEUED,
        created_at=now,
        poll_url=f"/v1/agent/jobs/{job_id}",
    )

@app.get("/v1/agent/jobs/{job_id}", response_model=JobResult)
async def get_job(job_id: str, request: Request, _key: str = Depends(require_api_key)):
    redis = request.app.state.redis
    data  = await redis.get(f"job:{job_id}")

    if not data:
        raise HTTPException(status_code=404, detail="Job not found or expired")

    job = json.loads(data)

    return JobResult(
        job_id=job["job_id"],
        status=job["status"],
        answer=job.get("answer"),
        error=job.get("error"),
        input_tokens=job.get("input_tokens", 0),
        output_tokens=job.get("output_tokens", 0),
        cost_usd=job.get("cost_usd", 0.0),
        duration_secs=job.get("duration_secs", 0.0),
        steps_taken=job.get("steps_taken", 0),
        created_at=job["created_at"],
        completed_at=job.get("completed_at"),
    )

@app.get("/v1/agent/jobs")
async def list_user_jobs(user_id: str, request: Request, _key: str = Depends(require_api_key)):
    """Return all active job IDs for a user."""
    redis = request.app.state.redis
    count = await redis.get(f"user_jobs:{user_id}")
    return {"user_id": user_id, "active_jobs": int(count or 0)}


@app.post("/v1/agent/transcribe", response_model=TranscribeResponse)
async def transcribe_voice(
    body: TranscribeRequest,
    _key: str = Depends(require_api_key),
):
    """Transcribe spoken audio into text for the voice-to-instruction composer."""
    text = await asyncio.to_thread(transcribe_audio, body.audio.model_dump())
    return TranscribeResponse(text=text)