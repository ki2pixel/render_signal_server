"""Tests for global error handlers and health endpoint headers."""

import logging

import pytest

pytestmark = pytest.mark.integration


def test_unknown_page_returns_404_not_500(flask_client):
    # Given an unknown non-API route
    # When
    response = flask_client.get("/definitely-missing-page")

    # Then
    assert response.status_code == 404


def test_unknown_api_returns_404_json(flask_client):
    # Given an unknown API route
    # When
    response = flask_client.get("/api/definitely-missing")

    # Then
    assert response.status_code == 404
    payload = response.get_json()
    assert payload is not None
    assert payload["success"] is False


def test_unknown_page_is_not_logged_as_error(flask_client, caplog):
    # Given / When
    caplog.clear()
    with caplog.at_level(logging.INFO):
        flask_client.get("/favicon.ico")

    # Then
    assert not [record for record in caplog.records if record.levelno >= logging.ERROR]
    assert any(
        "HTTP 404 on GET /favicon.ico" in record.getMessage()
        for record in caplog.records
    )


def test_unhandled_exception_returns_500_json(flask_app, flask_client, caplog):
    # Given a route that raises an unexpected exception
    @flask_app.route("/__test__/boom")
    def _boom():
        raise RuntimeError("boom")

    flask_app.config["PROPAGATE_EXCEPTIONS"] = False

    # When
    caplog.clear()
    with caplog.at_level(logging.ERROR):
        response = flask_client.get("/__test__/boom")

    # Then
    assert response.status_code == 500
    assert response.get_json()["success"] is False
    assert any(
        "Unhandled exception on GET /__test__/boom" in record.getMessage()
        for record in caplog.records
    )


def test_health_endpoint_disables_caching(flask_client):
    # Given / When
    response = flask_client.get("/health")

    # Then
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"


def test_magic_link_log_target_masks_token(flask_app):
    # Given a magic-link request containing a token
    from app_render import _request_target_for_logs

    # When
    with flask_app.test_request_context("/login/magic/secret.token.value"):
        target = _request_target_for_logs()

    # Then
    assert target == "/login/magic/<token>"
