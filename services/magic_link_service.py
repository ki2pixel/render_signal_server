"""
services.magic_link_service
~~~~~~~~~~~~~~~~~~~~~~~~~~~

Gestion sécurisée des magic links (authentification sans mot de passe) pour le dashboard.

La logique repose sur:
- Des tokens signés (HMAC SHA-256) dérivés de FLASK_SECRET_KEY
- Un stockage persistant (fichier JSON) pour la révocation / usage unique
- Un TTL configurable (MAGIC_LINK_TTL_SECONDS)
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta
from hashlib import sha256
from hmac import compare_digest, new as hmac_new
from pathlib import Path
from threading import RLock
from typing import Any, Optional, Tuple

from services.config_service import ConfigService

try:
    import fcntl  # type: ignore
except Exception:  # pragma: no cover - platform dependent
    fcntl = None  # type: ignore


@dataclass
class MagicLinkRecord:
    expires_at: Optional[float]
    consumed: bool = False
    consumed_at: Optional[float] = None
    single_use: bool = True

    @classmethod
    def from_dict(cls, data: dict) -> "MagicLinkRecord":
        return cls(
            expires_at=float(data["expires_at"]) if data.get("expires_at") is not None else None,
            consumed=bool(data.get("consumed", False)),
            consumed_at=float(data["consumed_at"]) if data.get("consumed_at") is not None else None,
            single_use=bool(data.get("single_use", True)),
        )

    def to_dict(self) -> dict:
        return {
            "expires_at": self.expires_at,
            "consumed": self.consumed,
            "consumed_at": self.consumed_at,
            "single_use": self.single_use,
        }


class MagicLinkService:
    """Service responsable de la génération et de la validation des magic links."""

    _instance: Optional["MagicLinkService"] = None
    _instance_lock = RLock()

    def __init__(
        self,
        *,
        secret_key: str,
        storage_path: Path,
        ttl_seconds: int,
        config_service: Optional[ConfigService] = None,
        external_store: Any = None,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        if not secret_key:
            raise ValueError("FLASK_SECRET_KEY est requis pour les magic links.")

        self._secret_key = secret_key.encode("utf-8")
        self._storage_path = Path(storage_path)
        self._ttl_seconds = max(60, int(ttl_seconds or 0))  # minimum 1 minute
        self._config_service = config_service or ConfigService()
        self._external_store = external_store
        redis_url = os.environ.get("REDIS_URL")
        php_enabled = bool(
            os.environ.get("EXTERNAL_CONFIG_BASE_URL")
            and os.environ.get("CONFIG_API_TOKEN")
        )
        redis_enabled = bool(
            isinstance(redis_url, str)
            and redis_url.strip()
            and str(os.environ.get("CONFIG_STORE_DISABLE_REDIS", "")).strip().lower()
            not in {"1", "true", "yes", "y", "on"}
        )
        self._external_store_enabled = bool(self._external_store is not None and (redis_enabled or php_enabled))
        self._logger = logger or logging.getLogger(__name__)
        self._file_lock = RLock()

        self._storage_path.parent.mkdir(parents=True, exist_ok=True)
        # Nettoyage initial
        self._cleanup_expired_tokens()

    # --------------------------------------------------------------------- #
    # Singleton helpers
    # --------------------------------------------------------------------- #
    @classmethod
    def get_instance(cls, **kwargs) -> "MagicLinkService":
        with cls._instance_lock:
            if cls._instance is None:
                if not kwargs:
                    from config import settings

                    try:
                        from config import app_config_store as _app_config_store
                    except Exception:  # pragma: no cover - defensive
                        _app_config_store = None

                    kwargs = {
                        "secret_key": settings.FLASK_SECRET_KEY,
                        "storage_path": settings.MAGIC_LINK_TOKENS_FILE,
                        "ttl_seconds": settings.MAGIC_LINK_TTL_SECONDS,
                        "config_service": ConfigService(),
                        "external_store": _app_config_store,
                    }
                cls._instance = cls(**kwargs)
            return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        """Utilisé uniquement dans les tests pour réinitialiser le singleton."""
        with cls._instance_lock:
            cls._instance = None

    # --------------------------------------------------------------------- #
    # Public API
    # --------------------------------------------------------------------- #
    def generate_token(self, *, unlimited: bool = False) -> Tuple[str, Optional[datetime]]:
        """Génère un token unique et retourne (token, expiration datetime UTC ou None).

        Args:
            unlimited: Lorsque True, le lien n'expire pas et reste réutilisable.
        """
        token_id = secrets.token_urlsafe(16)
        if unlimited:
            expires_component = "permanent"
            expires_at_dt = None
        else:
            expires_at_dt = datetime.now(timezone.utc) + timedelta(seconds=self._ttl_seconds)
            expires_component = str(int(expires_at_dt.timestamp()))

        signature = self._sign_components(token_id, expires_component)
        token = f"{token_id}.{expires_component}.{signature}"

        record = MagicLinkRecord(
            expires_at=None if unlimited else float(expires_component),
            single_use=not unlimited,
        )
        with self._file_lock:
            state = self._load_state()
            state[token_id] = record
            self._save_state(state)

        try:
            self._logger.info(
                "MAGIC_LINK: token generated (expires_at=%s)",
                expires_at_dt.isoformat() if expires_at_dt else "permanent",
            )
        except Exception:
            pass

        return token, expires_at_dt

    def consume_token(self, token: str) -> Tuple[bool, str]:
        """Valide et consomme un token.

        Returns:
            Tuple[bool, str]: (success, message_or_username)
        """
        ok, msg, token_id, expires_epoch = self._verify_token_validity(token)
        if not ok or not token_id:
            return False, msg

        ok, msg = self._process_token_consumption(token_id, expires_epoch)
        if not ok:
            return False, msg

        from utils.text_helpers import mask_sensitive_data
        username = self._config_service.get_dashboard_user()
        try:
            self._logger.info("MAGIC_LINK: token %s consommé par %s", mask_sensitive_data(token_id, "token"), mask_sensitive_data(username, "username"))
        except Exception:
            pass

        return True, username

    def validate_token(self, token: str) -> Tuple[bool, str]:
        """Validate a token without consuming it.

        GET handlers can be reached by email link scanners; a single-use token
        must only be consumed by the explicit confirmation POST.
        """
        ok, msg, token_id, _expires_epoch = self._verify_token_validity(token)
        if not ok or not token_id:
            return False, msg

        with self._file_lock:
            state = self._load_state()
            record = state.get(token_id)
            if not record:
                return False, "Token inconnu ou déjà consommé."

            record_obj = (
                record
                if isinstance(record, MagicLinkRecord)
                else MagicLinkRecord.from_dict(record)
            )
            if record_obj.single_use and record_obj.consumed:
                return False, "Token déjà utilisé."
            if (
                record_obj.expires_at is not None
                and record_obj.expires_at < time.time()
            ):
                return False, "Token expiré."

        return True, "ok"

    def _verify_token_validity(self, token: str) -> Tuple[bool, str, Optional[str], Optional[int]]:
        if not token:
            return False, "Token manquant.", None, None

        parts = token.strip().split(".")
        if len(parts) != 3:
            return False, "Format de token invalide.", None, None
        token_id, expires_str, provided_sig = parts

        if not token_id:
            return False, "Token invalide.", None, None

        unlimited = expires_str == "permanent"
        if not unlimited and not expires_str.isdigit():
            return False, "Token invalide.", None, None

        expires_epoch = None if unlimited else int(expires_str)
        expected_sig = self._sign_components(token_id, expires_str)
        if not compare_digest(provided_sig, expected_sig):
            return False, "Signature de token invalide.", None, None

        now_epoch = time.time()
        if expires_epoch is not None and expires_epoch < now_epoch:
            self._invalidate_token(token_id, reason="expired")
            return False, "Token expiré.", None, None

        return True, "ok", token_id, expires_epoch

    def _process_token_consumption(self, token_id: str, expires_epoch: Optional[int]) -> Tuple[bool, str]:
        now_epoch = time.time()
        with self._file_lock:
            state = self._load_state()
            record = state.get(token_id)
            if not record:
                return False, "Token inconnu ou déjà consommé."

            record_obj = (
                record if isinstance(record, MagicLinkRecord) else MagicLinkRecord.from_dict(record)
            )
            if record_obj.single_use and record_obj.consumed:
                return False, "Token déjà utilisé."

            if record_obj.expires_at is not None and record_obj.expires_at < now_epoch:
                # Expiré mais n'a pas encore été nettoyé.
                del state[token_id]
                self._save_state(state)
                return False, "Token expiré."

            if record_obj.single_use:
                record_obj.consumed = True
                record_obj.consumed_at = now_epoch
                state[token_id] = record_obj
                self._save_state(state)

        return True, "ok"

    def revoke_all_tokens(self) -> None:
        """Supprime l'intégralité des tokens stockés (fichier + store externe)."""
        with self._file_lock:
            state = self._load_state()
            if not state:
                return
            state.clear()
            self._save_state(state)
        try:
            self._logger.info("MAGIC_LINK: all tokens revoked")
        except Exception:
            pass

    def revoke_token(self, token_id: str) -> bool:
        """Supprime un token spécifique si présent."""
        if not token_id:
            return False
        removed = False
        with self._file_lock:
            state = self._load_state()
            if token_id in state:
                del state[token_id]
                self._save_state(state)
                removed = True
        if removed:
            try:
                self._logger.info("MAGIC_LINK: token %s revoked", token_id)
            except Exception:
                pass
        return removed

    # --------------------------------------------------------------------- #
    # Helpers
    # --------------------------------------------------------------------- #
    def _sign_components(self, token_id: str, expires_component: str) -> str:
        payload = f"{token_id}.{expires_component}".encode("utf-8")
        return hmac_new(self._secret_key, payload, sha256).hexdigest()

    def _load_state(self) -> dict:
        state = self._load_state_from_external_store()
        if state is not None:
            return state

        return self._load_state_from_file()

    def _save_state(self, state: dict) -> None:
        serializable = {
            key: (value.to_dict() if isinstance(value, MagicLinkRecord) else value)
            for key, value in state.items()
        }

        external_store_ok = self._save_state_to_external_store(serializable)
        try:
            self._save_state_to_file(serializable)
        except Exception:
            if not external_store_ok:
                raise

    def _load_state_from_external_store(self) -> Optional[dict]:
        if not self._external_store_enabled or self._external_store is None:
            return None
        try:
            try:
                raw = self._external_store.get_config_json(  # type: ignore[attr-defined]
                    "magic_link_tokens",
                    file_fallback=self._storage_path,
                )
            except TypeError:
                raw = self._external_store.get_config_json("magic_link_tokens")  # type: ignore[attr-defined]
            if not isinstance(raw, dict):
                return {}
            return self._clean_state(raw)
        except Exception:
            return None

    def _save_state_to_external_store(self, serializable: dict) -> bool:
        if not self._external_store_enabled or self._external_store is None:
            return False
        try:
            try:
                return bool(
                    self._external_store.set_config_json(  # type: ignore[attr-defined]
                        "magic_link_tokens",
                        serializable,
                        file_fallback=self._storage_path,
                    )
                )
            except TypeError:
                return bool(
                    self._external_store.set_config_json("magic_link_tokens", serializable)  # type: ignore[attr-defined]
                )
        except Exception:
            return False

    def _load_state_from_file(self) -> dict:
        if not self._storage_path.exists():
            return {}
        try:
            with self._interprocess_file_lock():
                with self._storage_path.open("r", encoding="utf-8") as f:
                    raw = json.load(f)
            if not isinstance(raw, dict):
                return {}
            return self._clean_state(raw)
        except Exception:
            return {}

    def _save_state_to_file(self, serializable: dict) -> None:
        tmp_path = self._storage_path.with_suffix(".tmp")
        with self._interprocess_file_lock():
            with tmp_path.open("w", encoding="utf-8") as f:
                json.dump(serializable, f, indent=2, sort_keys=True)
            os.replace(tmp_path, self._storage_path)

    def _clean_state(self, raw: dict) -> dict:
        cleaned: dict = {}
        for key, value in raw.items():
            if not isinstance(key, str) or not key:
                continue
            try:
                cleaned[key] = (
                    value
                    if isinstance(value, MagicLinkRecord)
                    else MagicLinkRecord.from_dict(value)
                )
            except Exception:
                continue
        return cleaned

    @contextmanager
    def _interprocess_file_lock(self):
        if fcntl is None:
            yield
            return

        lock_path = self._storage_path.with_suffix(self._storage_path.suffix + ".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with lock_path.open("a+", encoding="utf-8") as lock_file:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    try:
                        fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
                    except Exception:
                        pass
        except Exception:
            yield

    def _cleanup_expired_tokens(self) -> None:
        now_epoch = time.time()
        with self._file_lock:
            state = self._load_state()
            changed = False
            for key, value in list(state.items()):
                record = value if isinstance(value, MagicLinkRecord) else MagicLinkRecord.from_dict(value)
                if (
                    record.expires_at is not None
                    and record.expires_at < now_epoch - 60
                ) or (
                    record.consumed and record.consumed_at and record.consumed_at < now_epoch - 60
                ):
                    del state[key]
                    changed = True
            if changed:
                self._save_state(state)

    def _invalidate_token(self, token_id: str, reason: str) -> None:
        from utils.text_helpers import mask_sensitive_data
        with self._file_lock:
            state = self._load_state()
            if token_id in state:
                del state[token_id]
                self._save_state(state)
        try:
            self._logger.info("MAGIC_LINK: token %s invalidated (%s)", mask_sensitive_data(token_id, "token"), reason)
        except Exception:
            pass
