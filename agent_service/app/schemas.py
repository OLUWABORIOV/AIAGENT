from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from typing import List, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

ALLOWED_AUDIO_MIME_TYPES = {
    "audio/webm",
    "audio/mp4",
    "audio/mpeg",
    "audio/mp3",
    "audio/ogg",
    "audio/wav",
    "audio/x-wav",
    "audio/aac",
    "audio/flac",
}


class JobStatus(StrEnum):
    QUEUED    = "queued"
    RUNNING   = "running"
    COMPLETED = "completed"
    FAILED    = "failed"
    CANCELLED = "cancelled"


class AudioInput(BaseModel):
    data: str = Field(..., min_length=1, max_length=3_000_000)
    mime_type: str = Field(..., min_length=1)

    @field_validator("data", mode="before")
    @classmethod
    def validate_base64_data(cls, value: str) -> str:
        if not isinstance(value, str):
            raise ValueError("Audio data must be a base64 string")
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Audio data cannot be empty")
        try:
            decoded = base64.b64decode(cleaned, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("Audio data must be valid base64") from exc
        if not decoded:
            raise ValueError("Audio data cannot be empty")
        return cleaned

    @field_validator("mime_type", mode="before")
    @classmethod
    def validate_mime_type(cls, value: str) -> str:
        if not isinstance(value, str):
            raise ValueError("Audio mime_type must be a string")
        base_mime = value.split(";", 1)[0].strip().lower()
        if base_mime not in ALLOWED_AUDIO_MIME_TYPES:
            raise ValueError(f"Unsupported audio mime_type: {base_mime}")
        return base_mime


class AgentRequest(BaseModel):
    # ✅ Field(pattern=...) replaces constr(regex=...) in Pydantic v2
    question: str = Field(default="", max_length=4000)
    user_id:  str = Field(..., min_length=1, pattern=r"^[A-Za-z0-9_-]+$")
    documents: List[str] = Field(default_factory=list)
    audio: Optional[AudioInput] = None
    session_id: Optional[str] = None

    # ✅ field_validator replaces @validator in Pydantic v2
    @field_validator("question", mode="before")
    @classmethod
    def strip_question(cls, v: Optional[str]) -> str:
        if v is None:
            return ""
        return v.strip()

    @field_validator("user_id", mode="before")
    @classmethod
    def strip_user_id(cls, v: str) -> str:
        return v.strip()

    @field_validator("documents")
    @classmethod
    def validate_documents_length(cls, value: List[str]) -> List[str]:
        if len(value) > 10:
            raise ValueError("A maximum of 10 documents is allowed")
        return value

    @model_validator(mode="after")
    def require_question_or_audio(self) -> AgentRequest:
        if not self.question and self.audio is None:
            raise ValueError("Provide a question or an audio recording.")
        return self


class TranscribeRequest(BaseModel):
    audio: AudioInput


class TranscribeResponse(BaseModel):
    text: str


class JobResponse(BaseModel):
    job_id:     str
    status:     JobStatus
    created_at: datetime
    poll_url:   str


class JobResult(BaseModel):
    job_id:        str
    status:        JobStatus
    answer:        Optional[str] = None
    error:         Optional[str] = None
    input_tokens:  int   = 0
    output_tokens: int   = 0
    cost_usd:      float = 0.0
    duration_secs: float = 0.0
    steps_taken:   int   = 0
    created_at:    str   = ""
    completed_at:  Optional[str] = None

    @property
    def is_terminal(self) -> bool:
        return self.status in (JobStatus.COMPLETED, JobStatus.FAILED, JobStatus.CANCELLED)


class JobRecord(BaseModel):
    job_id:        str
    status:        JobStatus
    user_id:       str
    created_at:    str
    answer:        Optional[str] = None
    error:         Optional[str] = None
    input_tokens:  int   = 0
    output_tokens: int   = 0
    cost_usd:      float = 0.0
    duration_secs: float = 0.0
    steps_taken:   int   = 0
    started_at:    Optional[str] = None
    completed_at:  Optional[str] = None


@dataclass
class AgentOutput:
    answer:        str
    input_tokens:  int
    output_tokens: int
    cost_usd:      float
    duration_secs: float
    steps_taken:   int