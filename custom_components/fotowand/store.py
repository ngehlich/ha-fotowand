"""Daten der Fotowand: Waben, Fotos, Personen. Gespeichert in /config/.storage/fotowand."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import ntpath
import secrets
import sqlite3
from datetime import date
from typing import Any

import voluptuous as vol

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

DOMAIN = "fotowand"
STORAGE_VERSION = 1
MAX_HEXES = 2000
MAX_PERSONS = 2000
ROTATIONS = (0, 90, 180, 270)
# Nachbarn einer Wabe in axialen Koordinaten (flache Oberseite, wie im alten Programm).
NEIGHBOURS = ((1, 0), (-1, 0), (0, 1), (0, -1), (1, -1), (-1, 1))
ID_RE = r"^[A-Za-z0-9_-]{1,40}$"


def new_id(prefix: str) -> str:
    return prefix + secrets.token_hex(5)


def _text(max_len: int) -> Any:
    return vol.All(vol.Coerce(str), vol.Strip, vol.Length(max=max_len))


def _iso_date(value: Any) -> str:
    value = str(value or "").strip()
    if value:
        date.fromisoformat(value)
    return value


META_SCHEMA = vol.Schema(
    {
        vol.Optional("x"): vol.Coerce(float),
        vol.Optional("y"): vol.Coerce(float),
        vol.Optional("s"): vol.All(vol.Coerce(float), vol.Range(min=1)),
        vol.Optional("rot"): vol.All(vol.Coerce(int), vol.In(ROTATIONS)),
        vol.Optional("note"): _text(2000),
        vol.Optional("persons"): vol.All([vol.Match(ID_RE)], vol.Length(max=100)),
        vol.Optional("city"): _text(100),
        vol.Optional("country"): _text(100),
        vol.Optional("date"): _iso_date,
    },
    extra=vol.REMOVE_EXTRA,
)

PERSON_SCHEMA = vol.Schema(
    {
        vol.Optional("id"): vol.Match(ID_RE),
        vol.Required("first"): vol.All(vol.Coerce(str), vol.Strip, vol.Length(min=1, max=80)),
        vol.Optional("last", default=""): _text(80),
    },
    extra=vol.REMOVE_EXTRA,
)


def rotated_size(w: int, h: int, rot: int) -> tuple[int, int]:
    return (h, w) if rot in (90, 270) else (w, h)


def default_crop(w: int, h: int) -> dict[str, float]:
    """Wabe mittig, Breite 80 % der kürzeren Bildseite."""
    s = round(min(w, h) * 0.4)
    return {"x": w / 2, "y": h / 2, "s": max(1, s)}


class FotoStore:
    """Alle Daten der Fotowand."""

    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store[dict[str, Any]] = Store(
            hass, STORAGE_VERSION, DOMAIN, private=True, atomic_writes=True
        )
        self.lock = asyncio.Lock()
        self.rev = 0
        self.hexes: list[dict[str, Any]] = []
        self.photos: dict[str, dict[str, Any]] = {}
        self.persons: dict[str, dict[str, Any]] = {}
        self.secret = ""

    async def async_load(self) -> None:
        data = await self._store.async_load()
        if data:
            self.rev = int(data.get("rev", 0))
            self.hexes = list(data.get("hexes", []))
            self.photos = dict(data.get("photos", {}))
            self.persons = dict(data.get("persons", {}))
            self.secret = str(data.get("secret") or "")
        if not self.secret:
            self.secret = secrets.token_hex(32)
        if not self.hexes:
            self.hexes = [{"q": 0, "r": 0, "photo": None}]

    async def async_save(self) -> None:
        self.rev += 1
        await self._store.async_save(self.as_dict())

    def as_dict(self) -> dict[str, Any]:
        return {
            "rev": self.rev,
            "hexes": self.hexes,
            "photos": self.photos,
            "persons": self.persons,
            "secret": self.secret,
        }

    def token(self, photo_id: str, kind: str, version: int) -> str:
        """Fester Schlüssel je Bildversion, damit Browser die Vorschauen zwischenspeichern."""
        msg = f"{photo_id}:{kind}:{version}".encode()
        return hmac.new(self.secret.encode(), msg, hashlib.sha256).hexdigest()[:40]

    # Waben -----------------------------------------------------------------

    def hex_at(self, q: int, r: int) -> dict[str, Any] | None:
        return next((h for h in self.hexes if h["q"] == q and h["r"] == r), None)

    def add_hex(self, q: int, r: int) -> dict[str, Any]:
        if self.hex_at(q, r):
            raise vol.Invalid("Diese Wabe gibt es schon")
        if self.hexes and not any(self.hex_at(q + dq, r + dr) for dq, dr in NEIGHBOURS):
            raise vol.Invalid("Neue Waben müssen an eine vorhandene grenzen")
        if len(self.hexes) >= MAX_HEXES:
            raise vol.Invalid("Zu viele Waben")
        cell = {"q": q, "r": r, "photo": None}
        self.hexes.append(cell)
        return cell

    def remove_hex(self, q: int, r: int) -> dict[str, Any] | None:
        """Wabe entfernen. Gibt das Foto zurück, das darauf war (für den Papierkorb)."""
        cell = self.hex_at(q, r)
        if cell is None:
            raise vol.Invalid("Diese Wabe gibt es nicht")
        if len(self.hexes) == 1:
            raise vol.Invalid("Die letzte Wabe bleibt stehen")
        self.hexes.remove(cell)
        return self.photos.pop(cell["photo"], None) if cell.get("photo") else None

    def photo_of(self, q: int, r: int) -> dict[str, Any] | None:
        cell = self.hex_at(q, r)
        if cell and cell.get("photo"):
            return self.photos.get(cell["photo"])
        return None

    # Fotos -----------------------------------------------------------------

    def update_meta(self, photo: dict[str, Any], meta: dict[str, Any]) -> None:
        if "persons" in meta:
            meta["persons"] = [p for p in dict.fromkeys(meta["persons"]) if p in self.persons]
        rot_changed = "rot" in meta and meta["rot"] != photo.get("rot", 0)
        photo.update(meta)
        if rot_changed and photo.get("w"):
            w, h = rotated_size(photo["w"], photo["h"], photo["rot"])
            if not {"x", "y", "s"} <= meta.keys():
                photo.update(default_crop(w, h))
        photo["v"] = int(photo.get("v", 0)) + 1

    # Personen --------------------------------------------------------------

    def save_person(self, person: dict[str, Any]) -> dict[str, Any]:
        pid = person.get("id")
        if pid and pid in self.persons:
            self.persons[pid].update(first=person["first"], last=person["last"])
            return {"id": pid, **self.persons[pid]}
        if len(self.persons) >= MAX_PERSONS:
            raise vol.Invalid("Zu viele Personen")
        pid = new_id("m")
        self.persons[pid] = {"first": person["first"], "last": person["last"]}
        return {"id": pid, **self.persons[pid]}

    def delete_person(self, pid: str) -> None:
        self.persons.pop(pid, None)
        for photo in self.photos.values():
            if pid in photo.get("persons", []):
                photo["persons"] = [p for p in photo["persons"] if p != pid]


def read_kollage_db(path: str) -> dict[str, Any]:
    """Liest die SQLite-Datenbank des alten Programms (kollage.db) ein.

    Gibt Waben, Fotos (ohne Bilddatei, file=None, name=Dateiname) und Personen
    im neuen Format zurück. Läuft im Executor.
    """
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        cur = conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"hexagons", "images"} <= tables:
            raise vol.Invalid("Das ist keine Datenbank der Fotowand (Tabellen hexagons/images fehlen)")

        def rows(sql: str, needed: str) -> list[tuple]:
            return list(cur.execute(sql)) if needed in tables else []

        persons: dict[str, dict[str, Any]] = {}
        person_ids: dict[int, str] = {}
        for pid, first, last in rows("SELECT id, first_name, last_name FROM persons", "persons"):
            new = new_id("m")
            person_ids[pid] = new
            persons[new] = {"first": (first or "").strip() or "?", "last": (last or "").strip()}

        def name_map(table: str) -> dict[int, str]:
            return {i: (n or "").strip() for i, n in rows(f"SELECT id, name FROM {table}", table)}

        cities, countries = name_map("cities"), name_map("countries")
        photo_persons: dict[int, list[str]] = {}
        for person, photo in rows("SELECT id_person, id_photo FROM persons_on_photo ORDER BY id", "persons_on_photo"):
            if person in person_ids:
                photo_persons.setdefault(photo, []).append(person_ids[person])
        photo_city = {p: cities.get(c, "") for c, p in rows("SELECT city_id, photo_id FROM city_of_photo ORDER BY id", "city_of_photo")}
        photo_country = {p: countries.get(c, "") for c, p in rows("SELECT country_id, photo_id FROM country_of_photo ORDER BY id", "country_of_photo")}
        photo_date: dict[int, str] = {}
        for value, photo in rows("SELECT date, photo_id FROM date_of_photo ORDER BY id", "date_of_photo"):
            try:
                photo_date[photo] = date.fromisoformat(str(value).strip()[:10]).isoformat()
            except ValueError:
                pass

        images = {
            row[0]: row
            for row in cur.execute("SELECT id, file_path, description, x, y, size FROM images")
        }
        hexes: list[dict[str, Any]] = []
        photos: dict[str, dict[str, Any]] = {}
        seen: set[tuple[int, int]] = set()
        for q, r, image_id in cur.execute("SELECT q, r, image_id FROM hexagons ORDER BY id"):
            if (q, r) in seen:
                continue
            seen.add((q, r))
            cell: dict[str, Any] = {"q": int(q), "r": int(r), "photo": None}
            img = images.get(image_id) if image_id is not None else None
            if img:
                _, file_path, description, x, y, size = img
                new = new_id("p")
                photos[new] = {
                    "file": None,
                    "name": ntpath.basename(file_path or "").strip(),
                    "rot": 0,
                    "x": x, "y": y, "s": size,
                    "note": (description or "").strip(),
                    "persons": list(dict.fromkeys(photo_persons.get(image_id, []))),
                    "city": photo_city.get(image_id, ""),
                    "country": photo_country.get(image_id, ""),
                    "date": photo_date.get(image_id, ""),
                    "v": 1,
                }
                cell["photo"] = new
            hexes.append(cell)
    finally:
        conn.close()
    if not hexes:
        hexes = [{"q": 0, "r": 0, "photo": None}]
    return {"hexes": hexes, "photos": photos, "persons": persons}
