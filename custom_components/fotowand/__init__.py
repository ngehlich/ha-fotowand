"""Fotowand: digitale Waben-Fotowand in Home Assistant.

Die Daten (Waben, Ausschnitte, Personen, Orte, Daten) liegen in
/config/.storage/fotowand und sind damit Teil jeder Sicherung. Die Fotos liegen
unter /media/fotowand (originale/, cache/ für Vorschauen, papierkorb/ für
entfernte Fotos).

Bearbeitet wird in der Seitenleisten-App „Fotowand“. Für Dashboards gibt es die
Karten custom:fotowand-card (ganze Wand) und custom:fotowand-rueckblick-card
(„Heute vor X Jahren“). Beide werden automatisch geladen.
"""
from __future__ import annotations

import hmac
import logging
import os
import secrets
import time
import tempfile
from pathlib import Path
from urllib.parse import unquote
from typing import Any

import voluptuous as vol
from aiohttp import web

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import HomeAssistantView, StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import (
    async_dispatcher_connect,
    async_dispatcher_send,
)

from . import images
from .store import (
    DOMAIN,
    ID_RE,
    META_SCHEMA,
    PERSON_SCHEMA,
    FotoStore,
    default_crop,
    new_id,
    read_kollage_db,
    rotated_size,
)

_LOGGER = logging.getLogger(__name__)

VERSION = "1.1.0"
PANEL_URL = "fotowand"
STATIC_URL = "/fotowand_static/fotowand.js"
JS_FILE = Path(__file__).parent / "fotowand.js"
IMAGE_URL = "/api/fotowand/bild"
UPLOAD_URL = "/api/fotowand/upload"
IMPORT_DB_URL = "/api/fotowand/import/db"
IMPORT_IMAGE_URL = "/api/fotowand/import/bild"
SIGNAL = f"{DOMAIN}_changed"
REGISTERED = f"{DOMAIN}_registered"
MAX_UPLOAD = 15 * 1024 * 1024


def media_root(hass: HomeAssistant) -> Path:
    base = (hass.config.media_dirs or {}).get("local") or hass.config.path("media")
    return Path(base) / "fotowand"


def _get(hass: HomeAssistant) -> FotoStore | None:
    return hass.data.get(DOMAIN)


async def _changed(hass: HomeAssistant, store: FotoStore) -> None:
    await store.async_save()
    async_dispatcher_send(hass, SIGNAL, store.rev)


def _payload(store: FotoStore) -> dict[str, Any]:
    photos = {}
    for pid, photo in store.photos.items():
        out = {k: v for k, v in photo.items() if k != "file"}
        out["missing"] = not photo.get("file")
        if photo.get("file"):
            version = int(photo.get("v", 0))
            for kind in images.KINDS:
                token = store.token(pid, kind, version)
                out[f"url_{kind}"] = f"{IMAGE_URL}/{pid}/{kind}?v={version}&t={token}"
            if photo.get("w"):
                out["w"], out["h"] = rotated_size(photo["w"], photo["h"], photo.get("rot", 0))
        photos[pid] = out
    persons = [{"id": k, **v} for k, v in store.persons.items()]
    persons.sort(key=lambda p: (p["last"].lower(), p["first"].lower()))
    return {"rev": store.rev, "hexes": store.hexes, "photos": photos, "persons": persons}


def _ws_store(hass: HomeAssistant, connection: Any, msg_id: int) -> FotoStore | None:
    store = _get(hass)
    if store is None:
        connection.send_error(msg_id, "not_loaded", "Fotowand ist nicht eingerichtet")
    return store


# WebSocket ------------------------------------------------------------------

@websocket_api.websocket_command({vol.Required("type"): "fotowand/get"})
@callback
def ws_get(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    if (store := _ws_store(hass, connection, msg["id"])) is not None:
        connection.send_result(msg["id"], _payload(store))


COORDS = {vol.Required("q"): vol.Coerce(int), vol.Required("r"): vol.Coerce(int)}


@websocket_api.websocket_command({vol.Required("type"): "fotowand/hex_add", **COORDS})
@websocket_api.async_response
async def ws_hex_add(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    if (store := _ws_store(hass, connection, msg["id"])) is None:
        return
    async with store.lock:
        try:
            store.add_hex(msg["q"], msg["r"])
        except vol.Invalid as err:
            connection.send_error(msg["id"], "invalid", str(err))
            return
        await _changed(hass, store)
    connection.send_result(msg["id"], {"rev": store.rev})


@websocket_api.websocket_command({vol.Required("type"): "fotowand/hex_remove", **COORDS})
@websocket_api.async_response
async def ws_hex_remove(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    if (store := _ws_store(hass, connection, msg["id"])) is None:
        return
    async with store.lock:
        cell = store.hex_at(msg["q"], msg["r"])
        pid = cell.get("photo") if cell else None
        try:
            photo = store.remove_hex(msg["q"], msg["r"])
        except vol.Invalid as err:
            connection.send_error(msg["id"], "invalid", str(err))
            return
        if photo and pid:
            await hass.async_add_executor_job(images.to_trash, media_root(hass), pid, photo)
        await _changed(hass, store)
    connection.send_result(msg["id"], {"rev": store.rev})


@websocket_api.websocket_command({vol.Required("type"): "fotowand/photo_remove", **COORDS})
@websocket_api.async_response
async def ws_photo_remove(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Foto von einer Wabe nehmen; die Wabe bleibt leer stehen."""
    if (store := _ws_store(hass, connection, msg["id"])) is None:
        return
    async with store.lock:
        cell = store.hex_at(msg["q"], msg["r"])
        if not cell or not cell.get("photo"):
            connection.send_error(msg["id"], "invalid", "Auf dieser Wabe ist kein Foto")
            return
        pid = cell["photo"]
        photo = store.photos.pop(pid, None)
        cell["photo"] = None
        if photo:
            await hass.async_add_executor_job(images.to_trash, media_root(hass), pid, photo)
        await _changed(hass, store)
    connection.send_result(msg["id"], {"rev": store.rev})


@websocket_api.websocket_command(
    {vol.Required("type"): "fotowand/photo_save", **COORDS, vol.Required("meta"): dict}
)
@websocket_api.async_response
async def ws_photo_save(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    if (store := _ws_store(hass, connection, msg["id"])) is None:
        return
    try:
        meta = META_SCHEMA(msg["meta"])
    except (vol.Invalid, ValueError) as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    async with store.lock:
        photo = store.photo_of(msg["q"], msg["r"])
        if photo is None:
            connection.send_error(msg["id"], "invalid", "Auf dieser Wabe ist kein Foto")
            return
        store.update_meta(photo, meta)
        await _changed(hass, store)
    connection.send_result(msg["id"], {"rev": store.rev})


@websocket_api.websocket_command(
    {vol.Required("type"): "fotowand/person_save", vol.Required("person"): dict}
)
@websocket_api.async_response
async def ws_person_save(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    if (store := _ws_store(hass, connection, msg["id"])) is None:
        return
    try:
        person = PERSON_SCHEMA(msg["person"])
    except vol.Invalid as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    async with store.lock:
        try:
            saved = store.save_person(person)
        except vol.Invalid as err:
            connection.send_error(msg["id"], "invalid", str(err))
            return
        await _changed(hass, store)
    connection.send_result(msg["id"], {"person": saved, "rev": store.rev})


@websocket_api.websocket_command(
    {vol.Required("type"): "fotowand/person_delete", vol.Required("person_id"): vol.Match(ID_RE)}
)
@websocket_api.async_response
async def ws_person_delete(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    if (store := _ws_store(hass, connection, msg["id"])) is None:
        return
    async with store.lock:
        store.delete_person(msg["person_id"])
        await _changed(hass, store)
    connection.send_result(msg["id"], {"rev": store.rev})


@websocket_api.websocket_command({vol.Required("type"): "fotowand/subscribe"})
@callback
def ws_subscribe(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Meldet Änderungen, damit offene Karten und Geräte sofort nachladen."""

    @callback
    def forward(rev: int) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], {"rev": rev}))

    connection.subscriptions[msg["id"]] = async_dispatcher_connect(hass, SIGNAL, forward)
    connection.send_result(msg["id"])


# HTTP -----------------------------------------------------------------------

def _json(data: dict[str, Any], status: int = 200) -> web.Response:
    return web.json_response(data, status=status, headers={"Cache-Control": "no-store"})


async def _read_form(request: web.Request) -> tuple[dict[str, str], tuple[str, bytes] | None]:
    """Liest ein multipart-Formular: Textfelder und höchstens eine Datei (Feld file)."""
    fields: dict[str, str] = {}
    upload: tuple[str, bytes] | None = None
    reader = await request.multipart()
    while (part := await reader.next()) is not None:
        if part.name == "file":
            data = bytearray()
            while chunk := await part.read_chunk(256 * 1024):
                data.extend(chunk)
                if len(data) > MAX_UPLOAD:
                    raise web.HTTPRequestEntityTooLarge(max_size=MAX_UPLOAD, actual_size=len(data))
            upload = (part.filename or "", bytes(data))
        elif part.name:
            fields[part.name] = (await part.text())[:200]
    return fields, upload


IMPORT_TOKENS = f"{DOMAIN}_import_tokens"
IMPORT_TOKEN_TTL = 3 * 3600


def _import_allowed(request: web.Request) -> bool:
    """Import nur für angemeldete Admins oder mit einem kurzlebigen Import-Schlüssel."""
    user = request.get("hass_user")
    if request.get("ha_authenticated") and user is not None:
        return bool(user.is_admin)
    token = request.query.get("token", "")
    tokens: dict[str, float] = request.app["hass"].data.get(IMPORT_TOKENS, {})
    now = time.monotonic()
    for key, until in list(tokens.items()):
        if until < now:
            tokens.pop(key, None)
    return bool(token) and any(hmac.compare_digest(token, key) for key in tokens)


@websocket_api.websocket_command({vol.Required("type"): "fotowand/import_token"})
@websocket_api.require_admin
@callback
def ws_import_token(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    """Schlüssel, mit dem ein Skript (z. B. curl) für 3 Stunden importieren darf."""
    token = secrets.token_urlsafe(32)
    hass.data.setdefault(IMPORT_TOKENS, {})[token] = time.monotonic() + IMPORT_TOKEN_TTL
    connection.send_result(msg["id"], {
        "token": token,
        "valid_seconds": IMPORT_TOKEN_TTL,
        "db_url": f"{IMPORT_DB_URL}?token={token}",
        "image_url": f"{IMPORT_IMAGE_URL}?token={token}",
    })


class ImageView(HomeAssistantView):
    """Liefert Vorschauen (tile, full).

    Ohne Login, aber nur mit dem Schlüssel t, den fotowand/get (mit Login) mitgibt.
    Der Schlüssel gilt für genau eine Version eines Bildes; so bleiben die Links
    gleich und der Browser kann die Vorschauen zwischenspeichern.
    """

    url = IMAGE_URL + "/{photo_id}/{kind}"
    name = "fotowand:bild"
    requires_auth = False

    async def get(self, request: web.Request, photo_id: str, kind: str) -> web.StreamResponse:
        hass = request.app["hass"]
        store = _get(hass)
        if store is None or kind not in images.KINDS:
            return web.Response(status=404)
        photo = store.photos.get(photo_id)
        if not photo or not photo.get("file"):
            return web.Response(status=404)
        expected = store.token(photo_id, kind, int(photo.get("v", 0)))
        given = request.query.get("t", "")
        if request.query.get("v") != str(photo.get("v", 0)) or not hmac.compare_digest(given, expected):
            return web.Response(status=404)
        try:
            path = await hass.async_add_executor_job(
                images.render, media_root(hass), photo_id, dict(photo), kind
            )
        except (OSError, ValueError) as err:
            _LOGGER.warning("Fotowand: Vorschau für %s nicht möglich: %s", photo_id, err)
            return web.Response(status=404)
        return web.FileResponse(
            path, headers={"Cache-Control": "private, max-age=31536000, immutable"}
        )


class UploadView(HomeAssistantView):
    """Foto auf eine Wabe hochladen (neu oder ersetzen)."""

    url = UPLOAD_URL
    name = "fotowand:upload"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:
        hass = request.app["hass"]
        store = _get(hass)
        if store is None:
            return _json({"error": "Fotowand ist nicht eingerichtet"}, 503)
        try:
            fields, upload = await _read_form(request)
            q, r = int(fields["q"]), int(fields["r"])
        except (KeyError, ValueError):
            return _json({"error": "Wabe fehlt"}, 400)
        if upload is None:
            return _json({"error": "Keine Datei"}, 400)
        async with store.lock:
            cell = store.hex_at(q, r)
            if cell is None:
                return _json({"error": "Diese Wabe gibt es nicht"}, 404)
            pid = cell.get("photo") or new_id("p")
            try:
                info = await hass.async_add_executor_job(
                    images.save_original, media_root(hass), pid, upload[1]
                )
            except images.BadImage as err:
                return _json({"error": str(err)}, 400)
            photo = store.photos.get(pid) or {
                "note": "", "persons": [], "city": "", "country": "", "date": "", "v": 0,
            }
            photo.update(info, name=os.path.basename(upload[0])[:200], rot=0)
            photo.update(default_crop(info["w"], info["h"]))
            photo["v"] = int(photo.get("v", 0)) + 1
            store.photos[pid] = photo
            cell["photo"] = pid
            await _changed(hass, store)
        return _json({"photo": pid, "rev": store.rev})


class ImportDbView(HomeAssistantView):
    """kollage.db des alten Programms übernehmen. Ersetzt alle Waben und Personen."""

    url = IMPORT_DB_URL
    name = "fotowand:import_db"
    requires_auth = False

    async def post(self, request: web.Request) -> web.Response:
        hass = request.app["hass"]
        store = _get(hass)
        if store is None:
            return _json({"error": "Fotowand ist nicht eingerichtet"}, 503)
        if not _import_allowed(request):
            return _json({"error": "Nur für Administratoren"}, 403)
        fields, upload = await _read_form(request)
        if upload is None:
            return _json({"error": "Keine Datei"}, 400)
        if store.photos and fields.get("replace") != "1":
            return _json({"error": "Es sind schon Fotos da. Zum Ersetzen bestätigen."}, 409)

        def parse(data: bytes) -> dict[str, Any]:
            with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
                tmp.write(data)
            try:
                return read_kollage_db(tmp.name)
            finally:
                os.unlink(tmp.name)

        try:
            data = await hass.async_add_executor_job(parse, upload[1])
        except (vol.Invalid, Exception) as err:  # noqa: BLE001 - kaputte Datei
            return _json({"error": f"Datenbank nicht lesbar: {err}"}, 400)
        async with store.lock:
            old = dict(store.photos)
            store.hexes, store.photos, store.persons = data["hexes"], data["photos"], data["persons"]
            for pid, photo in old.items():
                await hass.async_add_executor_job(images.to_trash, media_root(hass), pid, photo)
            await _changed(hass, store)
        return _json({
            "hexes": len(store.hexes),
            "photos": len(store.photos),
            "persons": len(store.persons),
            "rev": store.rev,
        })


class ImportImageView(HomeAssistantView):
    """Bilddatei zum importierten Foto mit gleichem Dateinamen hochladen."""

    url = IMPORT_IMAGE_URL
    name = "fotowand:import_bild"
    requires_auth = False

    async def post(self, request: web.Request) -> web.Response:
        hass = request.app["hass"]
        store = _get(hass)
        if store is None:
            return _json({"error": "Fotowand ist nicht eingerichtet"}, 503)
        if not _import_allowed(request):
            return _json({"error": "Nur für Administratoren"}, 403)
        _, upload = await _read_form(request)
        if upload is None:
            return _json({"error": "Keine Datei"}, 400)
        raw = os.path.basename(upload[0].replace("\\", "/")).lower()
        # Manche Programme schicken den Dateinamen %-kodiert (Leerzeichen als %20).
        names = {raw, unquote(raw)}
        async with store.lock:
            matches = [
                (pid, p) for pid, p in store.photos.items()
                if not p.get("file") and (p.get("name") or "").lower() in names
            ]
            if not matches:
                return _json({"matched": 0, "name": upload[0]})
            for pid, photo in matches:
                try:
                    info = await hass.async_add_executor_job(
                        images.save_original, media_root(hass), pid, upload[1]
                    )
                except images.BadImage as err:
                    return _json({"error": str(err)}, 400)
                photo.update(info)
                if photo.get("s") is None or photo.get("x") is None or photo.get("y") is None:
                    photo.update(default_crop(info["w"], info["h"]))
                photo["v"] = int(photo.get("v", 0)) + 1
            await _changed(hass, store)
        return _json({"matched": len(matches), "name": upload[0], "rev": store.rev})


# Einrichtung ----------------------------------------------------------------

async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    store = FotoStore(hass)
    await store.async_load()
    hass.data[DOMAIN] = store
    url = f"{STATIC_URL}?v={VERSION}"

    if not hass.data.get(REGISTERED):
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL, str(JS_FILE), False)]
        )
        for view in (ImageView(), UploadView(), ImportDbView(), ImportImageView()):
            hass.http.register_view(view)
        for cmd in (
            ws_get, ws_hex_add, ws_hex_remove, ws_photo_remove, ws_photo_save,
            ws_person_save, ws_person_delete, ws_subscribe, ws_import_token,
        ):
            websocket_api.async_register_command(hass, cmd)
        # Karten für Dashboards ohne manuelle Ressource bereitstellen.
        frontend.add_extra_js_url(hass, url)
        hass.data[REGISTERED] = True

    await panel_custom.async_register_panel(
        hass,
        webcomponent_name="fotowand-panel",
        frontend_url_path=PANEL_URL,
        module_url=url,
        sidebar_title="Fotowand",
        sidebar_icon="mdi:hexagon-multiple-outline",
        embed_iframe=False,
        require_admin=False,
        config={"version": VERSION},
    )
    _LOGGER.debug("Fotowand geladen: %s Waben, %s Fotos", len(store.hexes), len(store.photos))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    frontend.async_remove_panel(hass, PANEL_URL)
    hass.data.pop(DOMAIN, None)
    return True
