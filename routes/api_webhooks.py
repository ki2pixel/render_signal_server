from __future__ import annotations

import os
import json
from pathlib import Path

from flask import Blueprint, jsonify, request, Response
from flask_login import login_required, current_user

from utils.time_helpers import parse_time_hhmm
from utils.validators import is_placeholder_webhook_url
from config import app_config_store as _store

from services import WebhookConfigService
from services.webhook_presets import normalize_preset_config, normalize_preset_name


WEBHOOK_DELIVERY_MODES = {"json", "form"}

bp = Blueprint("api_webhooks", __name__, url_prefix="/api/webhooks")

# Storage path kept compatible with legacy location used in app_render.py
WEBHOOK_CONFIG_FILE = (
    Path(__file__).resolve().parents[1] / "debug" / "webhook_config.json"
)

try:
    _webhook_service = WebhookConfigService.get_instance()
except ValueError:
    # Fallback: initialiser si pas encore fait (cas tests)
    _webhook_service = WebhookConfigService.get_instance(
        file_path=WEBHOOK_CONFIG_FILE,
        external_store=_store
    )


def _load_webhook_config() -> dict:
    """Load persisted config from DB if available, else file fallback.
    
    Uses WebhookConfigService (cache + validation).
    """
    # Force a reload to avoid serving stale values when another endpoint
    # or external store updated the data recently (cache TTL = 60s).
    _webhook_service.reload()
    return _webhook_service.get_all_config()


def _save_webhook_config(config: dict) -> bool:
    """Persist config to DB with file fallback.
    
    Uses WebhookConfigService (validation automatique + cache invalidation).
    """
    success, _ = _webhook_service.update_config(config)
    return success


def _mask_url(url: str | None) -> str | None:
    if not url:
        return None
    if url.startswith("http"):
        parts = url.split("/")
        if len(parts) > 3:
            return f"{parts[0]}//{parts[2]}/***"
        return url[:30] + "***"
    return None


@bp.route("/config", methods=["GET"])
@login_required
def get_webhook_config() -> Response | tuple[Response, int]:
    persisted = _load_webhook_config()

    # Environment defaults for webhook configuration
    webhook_url = persisted.get("webhook_url") or os.environ.get("WEBHOOK_URL")
    webhook_ssl_verify = persisted.get(
        "webhook_ssl_verify",
        os.environ.get("WEBHOOK_SSL_VERIFY", "true").strip().lower()
        in ("1", "true", "yes", "on"),
    )
    # New: global enable/disable for sending webhooks (default: true)
    webhook_sending_enabled = persisted.get(
        "webhook_sending_enabled",
        os.environ.get("WEBHOOK_SENDING_ENABLED", "true").strip().lower()
        in ("1", "true", "yes", "on"),
    )
    # Time window for global webhook toggle (may be empty strings)
    webhook_time_start = (persisted.get("webhook_time_start") or "").strip()
    webhook_time_end = (persisted.get("webhook_time_end") or "").strip()
    
    # Absence pause configuration
    absence_pause_enabled = persisted.get("absence_pause_enabled", False)
    absence_pause_days = persisted.get("absence_pause_days", [])
    if not isinstance(absence_pause_days, list):
        absence_pause_days = []

    webhook_delivery_mode = str(
        persisted.get("webhook_delivery_mode")
        or os.environ.get("WEBHOOK_DELIVERY_MODE", "json")
    ).strip().lower()
    if webhook_delivery_mode not in WEBHOOK_DELIVERY_MODES:
        webhook_delivery_mode = "json"

    webhook_fallback_on_415 = persisted.get("webhook_fallback_on_415")
    if webhook_fallback_on_415 is None:
        webhook_fallback_on_415 = os.environ.get(
            "WEBHOOK_FALLBACK_ON_415", "true"
        ).strip().lower() in ("1", "true", "yes", "on")

    config = {
        # Always mask webhook_url in API response for safety
        "webhook_url": _mask_url(webhook_url),
        "webhook_ssl_verify": webhook_ssl_verify,
        "webhook_sending_enabled": bool(webhook_sending_enabled),
        "webhook_delivery_mode": webhook_delivery_mode,
        "webhook_fallback_on_415": bool(webhook_fallback_on_415),
        # Expose as None when empty to be explicit in API response
        "webhook_time_start": webhook_time_start or None,
        "webhook_time_end": webhook_time_end or None,
        "absence_pause_enabled": bool(absence_pause_enabled),
        "absence_pause_days": absence_pause_days,
    }
    return jsonify({"success": True, "config": config}), 200


def _parse_and_validate_webhook_payload(payload: dict) -> tuple[dict, Response | tuple[Response, int] | None]:
    updates = {}

    if "webhook_url" in payload:
        val = payload["webhook_url"].strip() if payload["webhook_url"] else None
        if val and not val.startswith("https://"):
            return {}, (jsonify({"success": False, "message": "webhook_url doit être une URL HTTPS valide."}), 400)
        if val and is_placeholder_webhook_url(val):
            return {}, (jsonify({"success": False, "message": "webhook_url ne peut pas être une URL placeholder (ex: example.com)."}), 400)
        updates["webhook_url"] = val

    if "webhook_ssl_verify" in payload:
        updates["webhook_ssl_verify"] = bool(payload["webhook_ssl_verify"])

    if "webhook_delivery_mode" in payload:
        mode = str(payload.get("webhook_delivery_mode") or "").strip().lower()
        if mode not in WEBHOOK_DELIVERY_MODES:
            return {}, (jsonify({"success": False, "message": "webhook_delivery_mode doit être 'json' ou 'form'."}), 400)
        updates["webhook_delivery_mode"] = mode

    if "webhook_fallback_on_415" in payload:
        updates["webhook_fallback_on_415"] = bool(payload["webhook_fallback_on_415"])

    if "webhook_sending_enabled" in payload:
        updates["webhook_sending_enabled"] = bool(payload["webhook_sending_enabled"])
    
    if "absence_pause_enabled" in payload:
        updates["absence_pause_enabled"] = bool(payload["absence_pause_enabled"])
    
    if "absence_pause_days" in payload:
        days = payload["absence_pause_days"]
        if not isinstance(days, list):
            return {}, (jsonify({"success": False, "message": "absence_pause_days doit être une liste."}), 400)
        valid_days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
        normalized_days = [str(d).strip().lower() for d in days if isinstance(d, str)]
        invalid_days = [d for d in normalized_days if d not in valid_days]
        if invalid_days:
            return {}, (jsonify({"success": False, "message": f"Jours invalides: {', '.join(invalid_days)}"}), 400)
        updates["absence_pause_days"] = normalized_days
    
    if updates.get("absence_pause_enabled") and not updates.get("absence_pause_days"):
        return {}, (jsonify({"success": False, "message": "Au moins un jour doit être sélectionné pour activer la pause absence."}), 400)

    if "webhook_time_start" in payload or "webhook_time_end" in payload:
        start = (str(payload.get("webhook_time_start", "")) or "").strip()
        end = (str(payload.get("webhook_time_end", "")) or "").strip()
        if start == "" and end == "":
            updates["webhook_time_start"] = ""
            updates["webhook_time_end"] = ""
        else:
            if not start or not end:
                return {}, (jsonify({"success": False, "message": "Both webhook_time_start and webhook_time_end are required (or both empty to clear)."}), 400)
            if parse_time_hhmm(start) is None or parse_time_hhmm(end) is None:
                return {}, (jsonify({"success": False, "message": "Invalid time format. Use HHhMM or HH:MM (e.g., 11h30, 17:45)."}), 400)
            updates["webhook_time_start"] = start
            updates["webhook_time_end"] = end

    obsolete_fields = ["recadrage_webhook_url", "autorepondeur_webhook_url", "polling_enabled"]
    for field in obsolete_fields:
        if field in updates:
            try:
                del updates[field]
            except Exception:
                pass

    return updates, None

@bp.route("/config", methods=["POST"])
@login_required
def update_webhook_config() -> Response | tuple[Response, int]:
    payload = request.get_json(silent=True) or {}
    updates, error_response = _parse_and_validate_webhook_payload(payload)
    if error_response:
        return error_response

    success, _msg = _webhook_service.update_config(updates)
    if not success:
        return (
            jsonify({"success": False, "message": "Erreur lors de la sauvegarde de la configuration."}),
            500,
        )

    return jsonify({"success": True, "message": "Configuration mise à jour avec succès."}), 200


# ---- Presets de configuration webhook ----

def _preset_error_response(message: str) -> tuple[Response, int]:
    if message == "Preset introuvable.":
        return jsonify({"success": False, "message": "Preset introuvable."}), 404
    if message.startswith("Un preset porte déjà"):
        return jsonify({"success": False, "message": message}), 400
    if message.startswith("Erreur lors de la sauvegarde"):
        return jsonify({"success": False, "message": message}), 500
    return jsonify({"success": False, "message": message}), 400


def _validate_preset_payload(payload: dict) -> tuple[bool, str, str, dict]:
    ok, message, name = normalize_preset_name(payload.get("name"))
    if not ok:
        return False, message, "", {}
    ok, message, config = normalize_preset_config(payload.get("config"))
    if not ok:
        return False, message, "", {}
    return True, "", name, config


@bp.route("/presets", methods=["GET"])
@login_required
def get_webhook_presets() -> Response | tuple[Response, int]:
    try:
        _webhook_service.reload()
        return jsonify({"success": True, "presets": _webhook_service.get_presets()}), 200
    except Exception:
        return (
            jsonify({"success": False, "message": "Erreur lors de la lecture des presets."}),
            500,
        )


@bp.route("/presets", methods=["POST"])
@login_required
def create_webhook_preset() -> Response | tuple[Response, int]:
    payload = request.get_json(silent=True) or {}
    ok, message, name, config = _validate_preset_payload(payload)
    if not ok:
        return jsonify({"success": False, "message": message}), 400
    success, message, preset = _webhook_service.create_preset(name, config)
    if not success:
        return _preset_error_response(message)
    return (
        jsonify(
            {
                "success": True,
                "message": message,
                "preset": preset,
                "presets": _webhook_service.get_presets(),
            }
        ),
        201,
    )


@bp.route("/presets/<preset_id>", methods=["PUT"])
@login_required
def update_webhook_preset(preset_id: str) -> Response | tuple[Response, int]:
    payload = request.get_json(silent=True) or {}
    ok, message, name, config = _validate_preset_payload(payload)
    if not ok:
        return jsonify({"success": False, "message": message}), 400
    success, message, preset = _webhook_service.update_preset(preset_id, name, config)
    if not success:
        return _preset_error_response(message)
    return jsonify(
        {
            "success": True,
            "message": message,
            "preset": preset,
            "presets": _webhook_service.get_presets(),
        }
    ), 200


@bp.route("/presets/<preset_id>", methods=["DELETE"])
@login_required
def delete_webhook_preset(preset_id: str) -> Response | tuple[Response, int]:
    success, message = _webhook_service.delete_preset(preset_id)
    if not success:
        return _preset_error_response(message)
    return jsonify(
        {
            "success": True,
            "message": message,
            "presets": _webhook_service.get_presets(),
        }
    ), 200


# ---- Dedicated time window for global webhook toggle ----

@bp.route("/time-window", methods=["GET"])
@login_required
def get_webhook_global_time_window() -> Response | tuple[Response, int]:
    cfg = _load_webhook_config()
    start = (cfg.get("webhook_time_start") or "").strip()
    end = (cfg.get("webhook_time_end") or "").strip()
    return jsonify({
        "success": True,
        "webhooks_time_start": start or None,
        "webhooks_time_end": end or None,
    }), 200


@bp.route("/time-window", methods=["POST"])
@login_required
def set_webhook_global_time_window() -> Response | tuple[Response, int]:
    payload = request.get_json(silent=True) or {}
    start = (payload.get("start") or "").strip()
    end = (payload.get("end") or "").strip()

    # Clear both -> disable constraint
    if start == "" and end == "":
        success, _ = _webhook_service.update_config({
            "webhook_time_start": "",
            "webhook_time_end": "",
        })
        if not success:
            return jsonify({"success": False, "message": "Erreur lors de la sauvegarde."}), 500
        return jsonify({
            "success": True,
            "message": "Time window cleared (no constraints).",
            "webhooks_time_start": None,
            "webhooks_time_end": None,
        }), 200

    # Require both values when not clearing
    if not start or not end:
        return jsonify({"success": False, "message": "Both start and end are required (or both empty to clear)."}), 400

    # Validate format using parse_time_hhmm
    if parse_time_hhmm(start) is None or parse_time_hhmm(end) is None:
        return jsonify({"success": False, "message": "Invalid time format. Use HHhMM or HH:MM (e.g., 11h30, 17:45)."}), 400

    success, _ = _webhook_service.update_config({
        "webhook_time_start": start,
        "webhook_time_end": end,
    })
    if not success:
        return jsonify({"success": False, "message": "Erreur lors de la sauvegarde."}), 500
    return jsonify({
        "success": True,
        "message": "Time window updated.",
        "webhooks_time_start": start,
        "webhooks_time_end": end,
    }), 200
