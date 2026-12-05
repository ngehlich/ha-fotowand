"""Bilddateien der Fotowand unter /media/fotowand (Originale, Vorschauen, Papierkorb).

Alles hier ist blockierend und läuft im Executor.
"""
from __future__ import annotations

import io
import shutil
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 200_000_000

KINDS = {
    # Ausschnitt für die Wabe auf der Wand (Quadrat 2s x 2s um die Mitte).
    "tile": 480,
    # Ganzes Bild für Ansicht und Editor (längste Seite).
    "full": 2048,
}
FORMATS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp"}


class BadImage(ValueError):
    """Datei ist kein lesbares Bild."""


def folders(root: Path) -> dict[str, Path]:
    return {
        "orig": root / "originale",
        "cache": root / "cache",
        "trash": root / "papierkorb",
    }


def save_original(root: Path, photo_id: str, data: bytes) -> dict[str, Any]:
    """Speichert ein hochgeladenes Bild als Original. EXIF-Drehung wird eingerechnet."""
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except Exception as err:  # noqa: BLE001 - Pillow wirft sehr verschiedene Fehler
        raise BadImage("Die Datei ist kein lesbares Bild (JPG, PNG oder WebP).") from err
    orientation = img.getexif().get(0x0112, 1)
    ext = FORMATS.get(img.format or "")
    out = folders(root)["orig"]
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob(f"{photo_id}.*"):
        old.unlink()
    if ext and orientation in (None, 1):
        name = photo_id + ext
        (out / name).write_bytes(data)
    else:
        img = ImageOps.exif_transpose(img)
        name = photo_id + ".jpg"
        if img.mode not in ("RGB", "L"):
            img = img.convert("RGB")
        img.save(out / name, "JPEG", quality=92)
    return {"file": name, "w": img.width, "h": img.height}


def _load_rotated(path: Path, rot: int) -> Image.Image:
    img = Image.open(path)
    img.load()
    if rot:
        # PIL dreht gegen den Uhrzeigersinn, rot zählt im Uhrzeigersinn.
        img = img.rotate(-rot, expand=True)
    return img


def _flatten(img: Image.Image) -> Image.Image:
    if img.mode in ("RGBA", "LA", "P"):
        img = img.convert("RGBA")
        bg = Image.new("RGB", img.size, (255, 255, 255))
        bg.paste(img, mask=img.split()[-1])
        return bg
    return img.convert("RGB") if img.mode != "RGB" else img


def render(root: Path, photo_id: str, photo: dict[str, Any], kind: str) -> Path:
    """Erzeugt (falls nötig) die Vorschau kind und gibt den Pfad zurück."""
    dirs = folders(root)
    version = int(photo.get("v", 0))
    target = dirs["cache"] / f"{photo_id}-{kind}-{version}.jpg"
    if target.exists():
        return target
    src = dirs["orig"] / photo["file"]
    img = _flatten(_load_rotated(src, int(photo.get("rot", 0))))
    if kind == "tile":
        s = float(photo.get("s") or min(img.size) * 0.4)
        x = float(photo.get("x") if photo.get("x") is not None else img.width / 2)
        y = float(photo.get("y") if photo.get("y") is not None else img.height / 2)
        box = (round(x - s), round(y - s), round(x + s), round(y + s))
        # crop füllt Bereiche außerhalb des Bildes schwarz, wie das alte Programm.
        img = img.crop(box)
        size = KINDS["tile"]
        img = img.resize((size, size), Image.Resampling.LANCZOS)
    else:
        img.thumbnail((KINDS["full"], KINDS["full"]), Image.Resampling.LANCZOS)
    dirs["cache"].mkdir(parents=True, exist_ok=True)
    for old in dirs["cache"].glob(f"{photo_id}-{kind}-*.jpg"):
        old.unlink()
    tmp = target.with_suffix(".tmp")
    img.save(tmp, "JPEG", quality=85, optimize=True)
    tmp.replace(target)
    return target


def image_size(root: Path, file: str) -> tuple[int, int]:
    with Image.open(folders(root)["orig"] / file) as img:
        return img.size


def to_trash(root: Path, photo_id: str, photo: dict[str, Any]) -> None:
    """Original in den Papierkorb, Vorschauen löschen. Nichts geht endgültig verloren."""
    dirs = folders(root)
    if photo.get("file"):
        src = dirs["orig"] / photo["file"]
        if src.exists():
            dirs["trash"].mkdir(parents=True, exist_ok=True)
            name = photo.get("name") or photo["file"]
            dest = dirs["trash"] / f"{photo_id}-{Path(name).name}"
            shutil.move(src, dest)
    for old in dirs["cache"].glob(f"{photo_id}-*.jpg"):
        old.unlink()

