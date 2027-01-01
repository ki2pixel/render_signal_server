"""Tests des presets de configuration webhook (service, validation, API)."""

from __future__ import annotations

import copy

import pytest

from services.webhook_config_service import WebhookConfigService
from services.webhook_presets import normalize_preset_config, normalize_preset_name


def _sample_config() -> dict:
    return {
        "urls_ssl": {
            "webhook_ssl_verify": True,
            "webhook_sending_enabled": True,
            "webhook_delivery_mode": "json",
            "webhook_fallback_on_415": True,
        },
        "absence": {
            "absence_pause_enabled": False,
            "absence_pause_days": [],
        },
        "global_time_window": {"start": "09:00", "end": "17:30"},
        "webhook_time_window": {"start": "", "end": ""},
    }


@pytest.fixture
def preset_service(tmp_path):
    return WebhookConfigService(tmp_path / "webhook_config.json")


@pytest.fixture
def presets_client(authenticated_flask_client, preset_service, monkeypatch):
    from routes import api_webhooks

    monkeypatch.setattr(api_webhooks, "_webhook_service", preset_service)
    return authenticated_flask_client


@pytest.mark.unit
def test_normalize_preset_config_normalizes_and_rejects_url():
    # Given
    config = _sample_config()
    config["absence"] = {
        "absence_pause_enabled": True,
        "absence_pause_days": [" Monday ", "monday", "FRIDAY"],
    }
    config["global_time_window"] = {"start": "9h00", "end": "17:30"}

    # When
    ok, message, normalized = normalize_preset_config(config)
    bad_url = dict(config)
    bad_url["webhook_url"] = "https://hook.eu2.make.com/secret"
    url_ok, url_message, _ = normalize_preset_config(bad_url)

    # Then
    assert ok is True
    assert message == ""
    assert normalized["absence"]["absence_pause_days"] == ["monday", "friday"]
    assert normalized["global_time_window"] == {"start": "09:00", "end": "17:30"}
    assert "webhook_url" not in normalized
    assert url_ok is False
    assert "URL webhook" in url_message


@pytest.mark.unit
def test_normalize_preset_name_validation():
    # Given / When / Then
    ok, message, name = normalize_preset_name("  Semaine  ")
    assert ok is True
    assert message == ""
    assert name == "Semaine"

    empty_ok, empty_message, _ = normalize_preset_name("   ")
    assert empty_ok is False
    assert "requis" in empty_message

    long_ok, long_message, _ = normalize_preset_name("x" * 81)
    assert long_ok is False
    assert "80" in long_message


@pytest.mark.unit
def test_normalize_preset_config_rejects_invalid_shapes():
    # Given
    cases = []
    cases.append(("not-a-dict", "objet"))
    cases.append(({}, "champs invalides"))

    urls_not_object = _sample_config()
    urls_not_object["urls_ssl"] = "bad"
    cases.append((urls_not_object, "urls_ssl doit être un objet"))

    bad_bool = _sample_config()
    bad_bool["urls_ssl"]["webhook_ssl_verify"] = "yes"
    cases.append((bad_bool, "booléen"))

    absence_days_not_list = _sample_config()
    absence_days_not_list["absence"]["absence_pause_days"] = "monday"
    cases.append((absence_days_not_list, "liste"))

    absence_day_not_string = _sample_config()
    absence_day_not_string["absence"]["absence_pause_days"] = [123]
    cases.append((absence_day_not_string, "chaînes"))

    invalid_day = _sample_config()
    invalid_day["absence"]["absence_pause_days"] = ["funday"]
    cases.append((invalid_day, "invalides"))

    window_not_object = _sample_config()
    window_not_object["webhook_time_window"] = "09:00-17:00"
    cases.append((window_not_object, "objet"))

    window_not_strings = _sample_config()
    window_not_strings["global_time_window"] = {"start": 9, "end": "17:00"}
    cases.append((window_not_strings, "chaînes horaires"))

    invalid_time = _sample_config()
    invalid_time["global_time_window"] = {"start": "25:00", "end": "17:00"}
    cases.append((invalid_time, "format horaire"))

    # When / Then
    for raw, expected in cases:
        ok, message, normalized = normalize_preset_config(raw)
        assert ok is False
        assert expected in message
        assert normalized == {}

    # Given / When / Then: nom non chaîne
    name_ok, name_message, name_value = normalize_preset_name(None)
    assert name_ok is False
    assert "requis" in name_message
    assert name_value == ""


@pytest.mark.unit
def test_webhook_presets_service_rejects_duplicates_and_reports_missing(
    tmp_path, monkeypatch
):
    # Given
    service = WebhookConfigService(tmp_path / "webhook_config.json")

    # When / Then: inexistant
    update_ok, update_message, _ = service.update_preset(
        "missing", "X", _sample_config()
    )
    assert update_ok is False
    assert update_message == "Preset introuvable."
    delete_ok, delete_message = service.delete_preset("missing")
    assert delete_ok is False
    assert delete_message == "Preset introuvable."

    # Given: un preset créé
    created_ok, _, preset = service.create_preset("Semaine", _sample_config())
    assert created_ok is True
    duplicate_ok, duplicate_message, _ = service.create_preset(
        " semaine ", _sample_config()
    )
    assert duplicate_ok is False
    assert "déjà" in duplicate_message

    # When: renommage vers un autre nom déjà pris
    second_ok, _, _ = service.create_preset("Week-end", _sample_config())
    assert second_ok is True
    rename_ok, rename_message, _ = service.update_preset(
        preset["id"], "Week-end", _sample_config()
    )
    # Then
    assert rename_ok is False
    assert "déjà" in rename_message

    # When: échec de sauvegarde
    monkeypatch.setattr(service, "_save_to_disk", lambda data: False)
    save_ok, save_message, _ = service.create_preset("Autre", _sample_config())
    update_ok, update_message, _ = service.update_preset(
        preset["id"], "Semaine", _sample_config()
    )
    delete_ok, delete_message = service.delete_preset(preset["id"])
    # Then
    assert save_ok is False
    assert update_ok is False
    assert delete_ok is False
    assert "Erreur lors de la sauvegarde" in save_message
    assert "Erreur lors de la sauvegarde" in update_message
    assert "Erreur lors de la sauvegarde" in delete_message


@pytest.mark.unit
def test_webhook_presets_service_persists_via_external_store(tmp_path):
    # Given
    class FakeStore:
        def __init__(self):
            self.values = {}

        def get_config_json(self, key, file_fallback=None):
            return copy.deepcopy(self.values.get(key, {}))

        def set_config_json(self, key, value, file_fallback=None):
            self.values[key] = copy.deepcopy(value)
            return True

    store = FakeStore()
    service = WebhookConfigService(
        file_path=tmp_path / "unused.json", external_store=store
    )

    # When
    ok, message, preset = service.create_preset("Semaine", _sample_config())
    reloaded = WebhookConfigService(
        file_path=tmp_path / "unused.json", external_store=store
    )
    presets = reloaded.get_presets()

    # Then
    assert ok is True
    assert message == "Preset enregistré."
    assert preset is not None
    assert len(presets) == 1
    assert presets[0]["name"] == "Semaine"
    assert presets[0]["config"] == _sample_config()
    assert "webhook_url" not in presets[0]["config"]
    assert "webhook_config" in store.values
    assert isinstance(store.values["webhook_config"].get("_updated_at"), str)


@pytest.mark.unit
def test_api_presets_require_auth(flask_client):
    # Given / When / Then
    assert flask_client.get("/api/webhooks/presets").status_code in (302, 401)
    assert flask_client.post("/api/webhooks/presets", json={}).status_code in (302, 401)


@pytest.mark.unit
def test_api_presets_crud_flow(presets_client):
    # Given
    config = _sample_config()

    # When (create)
    created = presets_client.post(
        "/api/webhooks/presets",
        json={"name": "Semaine", "config": config},
    )
    created_data = created.get_json()
    preset_id = created_data["preset"]["id"]
    listed = presets_client.get("/api/webhooks/presets").get_json()

    # Then
    assert created.status_code == 201
    assert created_data["success"] is True
    assert created_data["preset"]["config"] == config
    assert [p["id"] for p in listed["presets"]] == [preset_id]

    # When (update)
    updated_config = _sample_config()
    updated_config["urls_ssl"]["webhook_delivery_mode"] = "form"
    updated_config["absence"] = {
        "absence_pause_enabled": True,
        "absence_pause_days": ["Monday"],
    }
    updated = presets_client.put(
        f"/api/webhooks/presets/{preset_id}",
        json={"name": "Semaine 2", "config": updated_config},
    )
    updated_data = updated.get_json()

    # Then
    assert updated.status_code == 200
    assert updated_data["preset"]["name"] == "Semaine 2"
    assert (
        updated_data["preset"]["config"]["urls_ssl"]["webhook_delivery_mode"] == "form"
    )
    assert updated_data["preset"]["config"]["absence"]["absence_pause_days"] == [
        "monday"
    ]

    # When (delete)
    deleted = presets_client.delete(f"/api/webhooks/presets/{preset_id}")
    deleted_data = deleted.get_json()

    # Then
    assert deleted.status_code == 200
    assert deleted_data["success"] is True
    assert deleted_data["presets"] == []


@pytest.mark.unit
def test_api_preset_validation_failure_cases(presets_client):
    # Given
    invalid_cases = [
        ("not-a-dict", "objet"),
        (
            {
                **_sample_config(),
                "webhook_url": "https://hook.eu2.make.com/secret",
            },
            "URL webhook",
        ),
    ]

    # When / Then
    for config, expected in invalid_cases:
        response = presets_client.post(
            "/api/webhooks/presets",
            json={"name": "Test", "config": config},
        )
        assert response.status_code == 400
        assert expected in response.get_json()["message"]

    # Given: absence enabled without days
    absence_config = _sample_config()
    absence_config["absence"] = {
        "absence_pause_enabled": True,
        "absence_pause_days": [],
    }
    response = presets_client.post(
        "/api/webhooks/presets",
        json={"name": "Test", "config": absence_config},
    )
    # Then
    assert response.status_code == 400
    assert "jour" in response.get_json()["message"].lower()

    # Given: incomplete time window
    window_config = _sample_config()
    window_config["global_time_window"] = {"start": "09:00", "end": ""}
    response = presets_client.post(
        "/api/webhooks/presets",
        json={"name": "Test", "config": window_config},
    )
    # Then
    assert response.status_code == 400
    assert "début" in response.get_json()["message"].lower()


@pytest.mark.unit
def test_api_preset_duplicate_name_and_missing_id(presets_client):
    # Given
    config = _sample_config()
    first = presets_client.post(
        "/api/webhooks/presets",
        json={"name": "Semaine", "config": config},
    )
    preset_id = first.get_json()["preset"]["id"]

    # When
    duplicate = presets_client.post(
        "/api/webhooks/presets",
        json={"name": " semaine ", "config": config},
    )
    update_missing = presets_client.put(
        "/api/webhooks/presets/unknown",
        json={"name": "Autre", "config": config},
    )
    delete_missing = presets_client.delete("/api/webhooks/presets/unknown")

    # Then
    assert duplicate.status_code == 400
    assert "déjà" in duplicate.get_json()["message"]
    assert update_missing.status_code == 404
    assert delete_missing.status_code == 404

    # When: rename to own name should succeed
    own_name = presets_client.put(
        f"/api/webhooks/presets/{preset_id}",
        json={"name": "Semaine", "config": config},
    )
    # Then
    assert own_name.status_code == 200
