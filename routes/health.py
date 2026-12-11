from flask import Blueprint, jsonify, Response

# Health check blueprint
bp = Blueprint("health", __name__)


@bp.route("/health", methods=["GET"])
def health() -> Response:
    response = jsonify({"status": "ok"})
    response.headers["Cache-Control"] = "no-store"
    return response
