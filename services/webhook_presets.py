"""Validation des presets de configuration webhook.

Les presets ne contiennent jamais l'URL webhook (portée par l'environnement)
ni les règles de routage dynamique.
"""

from __future__ import annotations

from typing import Any

from utils.time_helpers import parse_time_hhmm

VALID_ABSENCE_DAYS = (
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
)
VALID_DELIVERY_MODES = {"json", "form"}
MAX_PRESET_NAME_LENGTH = 80

_URLS_SSL_KEYS = {
    "webhook_ssl_verify",
    "webhook_sending_enabled",
    "webhook_delivery_mode",
    "webhook_fallback_on_415",
}
_ABSENCE_KEYS = {"absence_pause_enabled", "absence_pause_days"}
_TIME_WINDOW_KEYS = {"start", "end"}
_CONFIG_KEYS = {"urls_ssl", "absence", "global_time_window", "webhook_time_window"}


def normalize_preset_name(raw: Any) -> tuple[bool, str, str]:
    """Valide et normalise le nom d'un preset."""
    if not isinstance(raw, str):
        return False, "Le nom du preset est requis.", ""
    name = raw.strip()
    if not name:
        return False, "Le nom du preset est requis.", ""
    if len(name) > MAX_PRESET_NAME_LENGTH:
        return (
            False,
            f"Le nom du preset ne doit pas dépasser {MAX_PRESET_NAME_LENGTH} caractères.",
            "",
        )
    return True, "", name


def _require_keys(raw: Any, expected: set[str], label: str) -> tuple[bool, str, dict]:
    if not isinstance(raw, dict):
        return False, f"{label} doit être un objet.", {}
    if set(raw.keys()) != expected:
        return False, f"{label} contient des champs invalides ou manquants.", {}
    return True, "", raw


def _normalize_time_window(raw: Any, label: str) -> tuple[bool, str, dict]:
    ok, msg, window = _require_keys(raw, _TIME_WINDOW_KEYS, label)
    empty = {"start": "", "end": ""}
    if not ok:
        return False, msg, empty
    start = window.get("start")
    end = window.get("end")
    if not isinstance(start, str) or not isinstance(end, str):
        return False, f"{label} doit contenir des chaînes horaires.", empty
    start = start.strip()
    end = end.strip()
    if not start and not end:
        return True, "", dict(empty)
    if not start or not end:
        return (
            False,
            f"{label}: renseignez le début et la fin (ou laissez les deux vides).",
            empty,
        )
    start_time = parse_time_hhmm(start)
    end_time = parse_time_hhmm(end)
    if start_time is None or end_time is None:
        return False, f"{label}: format horaire invalide (HH:MM attendu).", empty
    return (
        True,
        "",
        {
            "start": start_time.strftime("%H:%M"),
            "end": end_time.strftime("%H:%M"),
        },
    )


def _normalize_urls_ssl(raw: Any) -> tuple[bool, str, dict]:
    ok, msg, data = _require_keys(raw, _URLS_SSL_KEYS, "urls_ssl")
    if not ok:
        return False, msg, {}
    booleans = {}
    for key in (
        "webhook_ssl_verify",
        "webhook_sending_enabled",
        "webhook_fallback_on_415",
    ):
        value = data.get(key)
        if not isinstance(value, bool):
            return False, f"urls_ssl.{key} doit être un booléen.", {}
        booleans[key] = value
    mode = data.get("webhook_delivery_mode")
    if not isinstance(mode, str) or mode.strip().lower() not in VALID_DELIVERY_MODES:
        return False, "urls_ssl.webhook_delivery_mode doit être 'json' ou 'form'.", {}
    return (
        True,
        "",
        {
            **booleans,
            "webhook_delivery_mode": mode.strip().lower(),
        },
    )


def _normalize_absence(raw: Any) -> tuple[bool, str, dict]:
    ok, msg, data = _require_keys(raw, _ABSENCE_KEYS, "absence")
    if not ok:
        return False, msg, {}
    enabled = data.get("absence_pause_enabled")
    if not isinstance(enabled, bool):
        return False, "absence.absence_pause_enabled doit être un booléen.", {}
    days_raw = data.get("absence_pause_days")
    if not isinstance(days_raw, list):
        return False, "absence.absence_pause_days doit être une liste.", {}
    days: list[str] = []
    for item in days_raw:
        if not isinstance(item, str):
            return False, "absence.absence_pause_days doit contenir des chaînes.", {}
        day = item.strip().lower()
        if day not in VALID_ABSENCE_DAYS:
            return False, f"Jours d'absence invalides: {day}", {}
        if day not in days:
            days.append(day)
    if enabled and not days:
        return (
            False,
            "absence.absence_pause_days requiert au moins un jour lorsque l'absence est activée.",
            {},
        )
    return True, "", {"absence_pause_enabled": enabled, "absence_pause_days": days}


def normalize_preset_config(raw: Any) -> tuple[bool, str, dict]:
    """Valide la structure complète d'un preset et la normalise."""
    if isinstance(raw, dict) and "webhook_url" in raw:
        return False, "L'URL webhook n'est pas autorisée dans un preset.", {}
    ok, msg, data = _require_keys(raw, _CONFIG_KEYS, "config")
    if not ok:
        return False, msg, {}
    validators = (
        ("urls_ssl", _normalize_urls_ssl),
        ("absence", _normalize_absence),
    )
    normalized: dict[str, dict] = {}
    for key, validator in validators:
        ok, msg, value = validator(data.get(key))
        if not ok:
            return False, msg, {}
        normalized[key] = value
    for key in ("global_time_window", "webhook_time_window"):
        ok, msg, value = _normalize_time_window(data.get(key), key)
        if not ok:
            return False, msg, {}
        normalized[key] = value
    return True, "", normalized
