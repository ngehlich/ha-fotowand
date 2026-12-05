"""Tests für die Fotowand."""
from __future__ import annotations

import io
import sqlite3
from pathlib import Path

import aiohttp
import pytest
from PIL import Image
from pytest_homeassistant_custom_component.common import MockConfigEntry

from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component

from custom_components.fotowand import DOMAIN, media_root
from custom_components.fotowand.store import read_kollage_db


def jpeg(w: int = 400, h: int = 300, color=(200, 30, 30), orientation: int | None = None) -> bytes:
    img = Image.new("RGB", (w, h), color)
    # linke Hälfte blau, damit Drehung und Ausschnitt prüfbar sind
    img.paste((20, 20, 220), (0, 0, w // 2, h))
    buf = io.BytesIO()
    if orientation:
        exif = Image.Exif()
        exif[0x0112] = orientation
        img.save(buf, "JPEG", exif=exif)
    else:
        img.save(buf, "JPEG")
    return buf.getvalue()


def make_db(path: Path) -> None:
    conn = sqlite3.connect(path)
    c = conn.cursor()
    c.executescript(
        """
        CREATE TABLE hexagons (id INTEGER PRIMARY KEY, q INTEGER, r INTEGER, image_id INTEGER);
        CREATE TABLE images (id INTEGER PRIMARY KEY, file_path TEXT, description TEXT, x INTEGER, y INTEGER, size INTEGER);
        CREATE TABLE persons (id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT);
        CREATE TABLE persons_on_photo (id INTEGER PRIMARY KEY, id_person INTEGER, id_photo INTEGER);
        CREATE TABLE cities (id INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE city_of_photo (id INTEGER PRIMARY KEY, city_id INTEGER, photo_id INTEGER);
        CREATE TABLE countries (id INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE country_of_photo (id INTEGER PRIMARY KEY, country_id INTEGER, photo_id INTEGER);
        CREATE TABLE date_of_photo (id INTEGER PRIMARY KEY, date TEXT, photo_id INTEGER);
        INSERT INTO images VALUES (4, 'c:\\Users\\x\\src\\../images\\Urlaub 1.JPG', 'Strand', 200, 150, 100);
        INSERT INTO images VALUES (9, 'c:\\Users\\x\\src\\../images\\alt.jpg', '', 1, 1, 1);
        INSERT INTO hexagons VALUES (1, 0, 0, 4);
        INSERT INTO hexagons VALUES (2, 1, 0, NULL);
        INSERT INTO persons VALUES (1, 'Anna', 'Muster');
        INSERT INTO persons VALUES (2, 'Ben', 'Beispiel');
        INSERT INTO persons_on_photo VALUES (1, 1, 4);
        INSERT INTO persons_on_photo VALUES (2, 2, 4);
        INSERT INTO cities VALUES (1, 'Aachen');
        INSERT INTO city_of_photo VALUES (1, 1, 4);
        INSERT INTO countries VALUES (1, 'Deutschland');
        INSERT INTO country_of_photo VALUES (1, 1, 4);
        INSERT INTO date_of_photo VALUES (1, '2019-12-05', 4);
        """
    )
    conn.commit()
    conn.close()


@pytest.fixture
async def setup(hass: HomeAssistant, tmp_path: Path):
    hass.config.media_dirs = {"local": str(tmp_path / "media")}
    assert await async_setup_component(hass, "http", {})
    entry = MockConfigEntry(domain=DOMAIN, data={})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def test_read_kollage_db(tmp_path: Path) -> None:
    db = tmp_path / "kollage.db"
    make_db(db)
    data = read_kollage_db(str(db))
    assert len(data["hexes"]) == 2
    photo = next(iter(data["photos"].values()))
    assert photo["name"] == "Urlaub 1.JPG"
    assert (photo["x"], photo["y"], photo["s"]) == (200, 150, 100)
    assert photo["city"] == "Aachen" and photo["country"] == "Deutschland"
    assert photo["date"] == "2019-12-05" and photo["note"] == "Strand"
    names = {data["persons"][p]["first"] for p in photo["persons"]}
    assert names == {"Anna", "Ben"}
    assert photo["file"] is None


async def _post(client, url: str, fields: dict, file: tuple[str, bytes] | None = None):
    form = aiohttp.FormData()
    for k, v in fields.items():
        form.add_field(k, v)
    if file:
        form.add_field("file", file[1], filename=file[0], content_type="application/octet-stream")
    return await client.post(url, data=form)


async def test_full_flow(hass: HomeAssistant, setup, hass_ws_client, hass_client, hass_client_no_auth, tmp_path: Path) -> None:
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "fotowand/get"})
    res = await ws.receive_json()
    assert res["success"]
    assert res["result"]["hexes"] == [{"q": 0, "r": 0, "photo": None}]

    # Neue Wabe nur neben vorhandenen
    await ws.send_json({"id": 2, "type": "fotowand/hex_add", "q": 5, "r": 5})
    assert not (await ws.receive_json())["success"]
    await ws.send_json({"id": 3, "type": "fotowand/hex_add", "q": 1, "r": 0})
    assert (await ws.receive_json())["success"]

    client = await hass_client()
    resp = await _post(client, "/api/fotowand/upload", {"q": "1", "r": "0"}, ("bild.jpg", jpeg()))
    assert resp.status == 200, await resp.text()
    pid = (await resp.json())["photo"]
    root = media_root(hass)
    assert (root / "originale" / f"{pid}.jpg").exists()

    await ws.send_json({"id": 4, "type": "fotowand/person_save", "person": {"first": "Anna", "last": "Muster"}})
    person = (await ws.receive_json())["result"]["person"]
    await ws.send_json({
        "id": 5, "type": "fotowand/photo_save", "q": 1, "r": 0,
        "meta": {"x": 100, "y": 150, "s": 50, "persons": [person["id"], "unbekannt"], "city": "Aachen", "date": "2020-01-02", "note": "Hallo"},
    })
    assert (await ws.receive_json())["success"]

    await ws.send_json({"id": 6, "type": "fotowand/get"})
    data = (await ws.receive_json())["result"]
    photo = data["photos"][pid]
    assert photo["persons"] == [person["id"]]
    assert photo["w"] == 400 and photo["h"] == 300
    assert "file" not in photo

    # Vorschau ohne Login nur mit Schlüssel
    anon = await hass_client_no_auth()
    resp = await anon.get(photo["url_tile"])
    assert resp.status == 200
    tile = Image.open(io.BytesIO(await resp.read()))
    assert tile.size == (480, 480)
    # Ausschnitt x=100,s=50 liegt ganz in der blauen Hälfte
    r, g, b = tile.convert("RGB").getpixel((240, 240))
    assert b > 150 and r < 80
    bad = photo["url_tile"].replace("t=", "t=x")
    assert (await anon.get(bad)).status == 404
    resp = await anon.get(photo["url_full"])
    assert resp.status == 200

    # Drehen setzt den Ausschnitt neu und vertauscht Breite/Höhe
    await ws.send_json({"id": 7, "type": "fotowand/photo_save", "q": 1, "r": 0, "meta": {"rot": 90}})
    assert (await ws.receive_json())["success"]
    await ws.send_json({"id": 8, "type": "fotowand/get"})
    photo2 = (await ws.receive_json())["result"]["photos"][pid]
    assert (photo2["w"], photo2["h"]) == (300, 400)
    assert photo2["url_tile"] != photo["url_tile"]
    assert (await anon.get(photo["url_tile"])).status == 404  # alte Version ungültig
    resp = await anon.get(photo2["url_full"])
    full = Image.open(io.BytesIO(await resp.read()))
    assert full.size == (300, 400)

    # Person löschen nimmt sie vom Foto
    await ws.send_json({"id": 9, "type": "fotowand/person_delete", "person_id": person["id"]})
    assert (await ws.receive_json())["success"]

    # Wabe entfernen: Foto in den Papierkorb
    await ws.send_json({"id": 10, "type": "fotowand/hex_remove", "q": 1, "r": 0})
    assert (await ws.receive_json())["success"]
    assert not (root / "originale" / f"{pid}.jpg").exists()
    assert list((root / "papierkorb").iterdir())
    await ws.send_json({"id": 11, "type": "fotowand/hex_remove", "q": 0, "r": 0})
    assert not (await ws.receive_json())["success"]  # letzte Wabe bleibt


async def test_exif_upload(hass: HomeAssistant, setup, hass_ws_client, hass_client) -> None:
    client = await hass_client()
    resp = await _post(client, "/api/fotowand/upload", {"q": "0", "r": "0"}, ("hoch.jpg", jpeg(400, 300, orientation=6)))
    assert resp.status == 200
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "fotowand/get"})
    photo = next(iter((await ws.receive_json())["result"]["photos"].values()))
    assert (photo["w"], photo["h"]) == (300, 400)
    resp = await _post(client, "/api/fotowand/upload", {"q": "0", "r": "0"}, ("kaputt.jpg", b"kein bild"))
    assert resp.status == 400


async def test_import(hass: HomeAssistant, setup, hass_ws_client, hass_client, tmp_path: Path) -> None:
    db = tmp_path / "kollage.db"
    make_db(db)
    client = await hass_client()
    resp = await _post(client, "/api/fotowand/import/db", {}, ("kollage.db", db.read_bytes()))
    assert resp.status == 200, await resp.text()
    body = await resp.json()
    assert body == {**body, "hexes": 2, "photos": 1, "persons": 2}

    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "fotowand/get"})
    data = (await ws.receive_json())["result"]
    photo = next(iter(data["photos"].values()))
    assert photo["missing"] and "url_tile" not in photo

    resp = await _post(client, "/api/fotowand/import/bild", {}, ("fremd.jpg", jpeg()))
    assert (await resp.json())["matched"] == 0
    resp = await _post(client, "/api/fotowand/import/bild", {}, ("urlaub 1.jpg", jpeg()))
    j = await resp.json(); assert j["matched"] == 1, j

    await ws.send_json({"id": 2, "type": "fotowand/get"})
    photo = next(iter((await ws.receive_json())["result"]["photos"].values()))
    assert not photo["missing"] and photo["url_tile"]
    assert (photo["x"], photo["y"], photo["s"]) == (200, 150, 100)

    # Zweiter Import nur mit Bestätigung
    resp = await _post(client, "/api/fotowand/import/db", {}, ("kollage.db", db.read_bytes()))
    assert resp.status == 409
    resp = await _post(client, "/api/fotowand/import/db", {"replace": "1"}, ("kollage.db", db.read_bytes()))
    assert resp.status == 200
    assert list((media_root(hass) / "papierkorb").iterdir())


async def test_subscribe(hass: HomeAssistant, setup, hass_ws_client) -> None:
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "fotowand/subscribe"})
    assert (await ws.receive_json())["success"]
    await ws.send_json({"id": 2, "type": "fotowand/hex_add", "q": 0, "r": 1})
    msgs = [await ws.receive_json(), await ws.receive_json()]
    assert any(m.get("type") == "event" and m["id"] == 1 for m in msgs)


async def test_import_token(hass: HomeAssistant, setup, hass_ws_client, hass_client_no_auth, tmp_path: Path) -> None:
    db = tmp_path / "kollage.db"
    make_db(db)
    anon = await hass_client_no_auth()
    resp = await _post(anon, "/api/fotowand/import/db", {}, ("kollage.db", db.read_bytes()))
    assert resp.status == 403
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "fotowand/import_token"})
    res = (await ws.receive_json())["result"]
    resp = await _post(anon, res["db_url"], {}, ("kollage.db", db.read_bytes()))
    assert resp.status == 200, await resp.text()
    resp = await _post(anon, res["image_url"], {}, ("Urlaub 1.JPG", jpeg()))
    assert (await resp.json())["matched"] == 1
    resp = await _post(anon, "/api/fotowand/import/bild?token=falsch", {}, ("Urlaub 1.JPG", jpeg()))
    assert resp.status == 403
