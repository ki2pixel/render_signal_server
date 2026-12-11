from __future__ import annotations

from flask import (
    Blueprint,
    Response,
    make_response,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from flask_login import login_required, login_user, logout_user, current_user

from services import AuthService, ConfigService, MagicLinkService
from utils.limiter import limiter

bp = Blueprint("dashboard", __name__)

# Initialiser AuthService pour ce module
_config_service = ConfigService()
_auth_service = AuthService(_config_service)
_magic_link_service = MagicLinkService.get_instance()


def _complete_login(username: str, next_page: str | None) -> Response:
    user_obj = _auth_service.create_user(username)
    login_user(user_obj)
    session.permanent = True

    from urllib.parse import urlparse, urljoin
    if next_page:
        ref_url = urlparse(request.host_url)
        test_url = urlparse(urljoin(request.host_url, next_page))
        if not (test_url.scheme in ("http", "https") and ref_url.netloc == test_url.netloc):
            next_page = None

    return redirect(next_page or url_for("dashboard.serve_dashboard_main"))


@bp.route("/")
@login_required
def serve_dashboard_main() -> str:
    return render_template("dashboard.html")


@bp.route("/login", methods=["GET", "POST"])
@limiter.limit("5 per 5 minutes", methods=["POST"])
def login() -> Response | str:
    # If already authenticated, go to dashboard
    if current_user and getattr(current_user, "is_authenticated", False):
        return redirect(url_for("dashboard.serve_dashboard_main"))

    error_message = request.args.get("error")

    if request.method == "POST":
        next_page = request.args.get("next") or request.form.get("next")
        magic_token = request.form.get("magic_token")
        if magic_token:
            success, message = _magic_link_service.consume_token(magic_token.strip())
            if success:
                return _complete_login(message, next_page)
            error_message = message or "Token invalide."
        else:
            username = request.form.get("username")
            password = request.form.get("password")
            user_obj = _auth_service.create_user_from_credentials(username, password)
            if user_obj is not None:
                return _complete_login(user_obj.id, next_page)
            error_message = "Identifiants invalides."

    return render_template("login.html", url_for=url_for, error=error_message)


@bp.route("/login/magic/<token>", methods=["GET"])
def confirm_magic_link(token: str) -> Response | str:
    valid, message = _magic_link_service.validate_token(token)
    if not valid:
        return redirect(url_for("dashboard.login", error=message))

    response = make_response(
        render_template(
            "magic_link_confirm.html",
            token=token,
            next_page=request.args.get("next"),
        )
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@bp.route("/logout")
@login_required
def logout() -> Response:
    logout_user()
    return redirect(url_for("dashboard.login"))
