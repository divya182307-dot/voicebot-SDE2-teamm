"""Environment-based Speech-to-Text provider configuration loader (Days 28-29).

Safely resolves provider selection (mock vs. real vendor adapters) from
environment variables while guaranteeing offline mock-mode operation by default
with zero required credentials or API keys.
"""

from __future__ import annotations

import os
from typing import Mapping, Optional

from pydantic import BaseModel, ConfigDict, Field, SecretStr

from src.voice.adapter import AudioConfig, AudioEncoding, TranscriberConfig
from src.voice.exceptions import TranscriberAuthenticationError
from src.voice.orchestrator import OrchestratorConfig
from src.voice.preprocessing import AudioPreprocessorConfig


SUPPORTED_PROVIDERS = ("mock", "deepgram", "whisper", "google", "azure")


def _parse_bool(value: Optional[str], default: bool) -> bool:
    """Parse boolean environment strings safely."""
    if value is None:
        return default
    normalized = value.strip().lower()
    if normalized in ("1", "true", "yes", "on"):
        return True
    if normalized in ("0", "false", "no", "off"):
        return False
    return default


class ProviderSettings(BaseModel):
    """Resolved provider settings built from environment variables.

    Masks sensitive API keys via `SecretStr` so keys are never exposed in logs,
    representations, or serialized snapshots.
    """

    model_config = ConfigDict(extra="forbid")

    provider: str = Field(
        default="mock",
        description="Selected STT backend: 'mock', 'deepgram', 'whisper', 'google', or 'azure'",
    )
    api_key: Optional[SecretStr] = Field(
        default=None,
        description="Masked provider credential (only required when provider != 'mock')",
    )
    model: Optional[str] = Field(
        default=None,
        description="Provider-specific STT model identifier (e.g. 'nova-2', 'whisper-1')",
    )
    language: str = Field(default="en-US", description="BCP-47 language code")
    sample_rate_hertz: int = Field(default=16000, ge=8000, le=48000)
    channels: int = Field(default=1, ge=1, le=2)
    enable_preprocessing: bool = Field(default=False)
    enable_mock_fallback: bool = Field(default=True)
    confidence_threshold: float = Field(default=0.0, ge=0.0, le=1.0)
    low_confidence_action: str = Field(default="tag")

    @property
    def is_mock(self) -> bool:
        """True if running in offline mock mode."""
        return self.provider == "mock"

    @classmethod
    def from_env(
        cls,
        env: Optional[Mapping[str, str]] = None,
        require_api_key_for_real: bool = True,
    ) -> ProviderSettings:
        """Resolve provider settings from environment variables.

        Args:
            env: Optional mapping overriding `os.environ` (useful for tests).
            require_api_key_for_real: If True, raises TranscriberAuthenticationError
                when a non-mock provider is selected without credentials.
        """
        source = env if env is not None else os.environ
        provider = source.get("VOICEBOT_STT_PROVIDER", "mock").strip().lower() or "mock"
        if provider not in SUPPORTED_PROVIDERS:
            raise ValueError(
                f"Unsupported VOICEBOT_STT_PROVIDER '{provider}'. Expected one of {SUPPORTED_PROVIDERS}."
            )

        # Resolve credential cleanly across common vendor env var names
        raw_key = (
            source.get("VOICEBOT_STT_API_KEY")
            or (source.get("DEEPGRAM_API_KEY") if provider == "deepgram" else None)
            or (source.get("OPENAI_API_KEY") if provider == "whisper" else None)
            or (source.get("GOOGLE_APPLICATION_CREDENTIALS") if provider == "google" else None)
            or (source.get("AZURE_SPEECH_KEY") if provider == "azure" else None)
        )
        secret_key = SecretStr(raw_key.strip()) if raw_key and raw_key.strip() else None

        if require_api_key_for_real and provider != "mock" and secret_key is None:
            raise TranscriberAuthenticationError(
                f"Provider '{provider}' requires an API key via VOICEBOT_STT_API_KEY or vendor env var."
            )

        sample_rate = int(source.get("VOICEBOT_STT_SAMPLE_RATE", "16000"))
        channels = int(source.get("VOICEBOT_STT_CHANNELS", "1"))
        conf_threshold = float(source.get("VOICEBOT_STT_CONFIDENCE_THRESHOLD", "0.0"))

        return cls(
            provider=provider,
            api_key=secret_key,
            model=source.get("VOICEBOT_STT_MODEL") or None,
            language=source.get("VOICEBOT_STT_LANGUAGE", "en-US").strip() or "en-US",
            sample_rate_hertz=sample_rate,
            channels=channels,
            enable_preprocessing=_parse_bool(source.get("VOICEBOT_STT_ENABLE_PREPROCESSING"), False),
            enable_mock_fallback=_parse_bool(source.get("VOICEBOT_STT_ENABLE_MOCK_FALLBACK"), True),
            confidence_threshold=conf_threshold,
            low_confidence_action=source.get("VOICEBOT_STT_LOW_CONFIDENCE_ACTION", "tag").strip().lower(),
        )

    def to_transcriber_config(self) -> TranscriberConfig:
        """Build a TranscriberConfig matching these resolved settings."""
        return TranscriberConfig(
            audio_config=AudioConfig(
                encoding=AudioEncoding.PCM_S16LE,
                sample_rate_hertz=self.sample_rate_hertz,
                channels=self.channels,
            ),
            language=self.language,
            model=self.model,
        )

    def to_orchestrator_config(self) -> OrchestratorConfig:
        """Build an OrchestratorConfig matching these resolved settings."""
        preproc_cfg = (
            AudioPreprocessorConfig(
                target_sample_rate=16000,
                target_channels=1,
                enable_resampling=True,
                enable_normalization=True,
            )
            if self.enable_preprocessing
            else None
        )
        return OrchestratorConfig(
            enable_preprocessing=self.enable_preprocessing,
            preprocessor_config=preproc_cfg,
            transcriber_config=self.to_transcriber_config(),
            confidence_threshold=self.confidence_threshold,
            low_confidence_action=self.low_confidence_action,
            enable_mock_fallback=self.enable_mock_fallback,
        )
