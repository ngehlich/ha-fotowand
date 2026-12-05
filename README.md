# Fotowand für Home Assistant

Digitale Waben-Fotowand (Hexagon-Kollage) in Home Assistant: die ganze Wand als Dashboard-Karte, ein täglicher Rückblick „Heute vor X Jahren“ und ein Editor in der Seitenleiste.

## Was es kann

- **Seitenleisten-App „Fotowand“** (`/fotowand`)
  - Wand mit Filtern nach Person, Land und Jahr. Ein Tipp auf eine Wabe öffnet das Foto mit Datum, Ort und Personen.
  - **Bearbeiten**: über ein gestricheltes **+** neue Waben anlegen, Foto hochladen (auch vom Handy), den Wabenausschnitt per Finger oder Maus verschieben, Größe einstellen, Foto drehen, Datum, Stadt, Land, Personen und Beschreibung pflegen.
  - **Personen**: umbenennen und löschen.
  - **Statistik**: belegte und freie Waben, Top-Personen, Paare, Länder und Jahre.
  - **Import** aus dem alten PyQt-Programm (`kollage.db` und der Ordner `images`).
  - `?edit=q,r` öffnet direkt den Editor einer Wabe, `?back=/pfad` zeigt einen Zurück-Pfeil.
- **Karte `custom:fotowand-card`**: die ganze Wand, mit Filtern. Ein Tipp öffnet das Foto, darin kann man blättern.
- **Karte `custom:fotowand-rueckblick-card`**: ein Foto von heute, dieser Woche (±3 Tage) oder diesem Monat in früheren Jahren. Gibt es keins, zeigt sie ein anderes Foto. Die Auswahl wechselt täglich, mit **›** blättert man weiter.

Beide Karten lädt die Integration selbst. Eine Dashboard-Ressource ist nicht nötig.

```yaml
type: custom:fotowand-card
filter: true        # Filter über der Wand (Standard: true)
title: Fotowand     # optional
```

```yaml
type: custom:fotowand-rueckblick-card
title: Fotowand     # optional, steht vor „Heute vor 3 Jahren“
height: 220px       # Mindesthöhe (Standard: 220px)
```

## Wo die Daten liegen

| Was | Wo |
| --- | --- |
| Waben, Ausschnitte, Personen, Orte, Daten | `/config/.storage/fotowand` (in jeder Sicherung) |
| Originalfotos | `/media/fotowand/originale/` |
| Vorschauen (werden bei Bedarf neu erzeugt) | `/media/fotowand/cache/` |
| Entfernte Fotos | `/media/fotowand/papierkorb/` (es wird nie endgültig gelöscht) |

`/media` gehört bei Teil-Sicherungen nur dazu, wenn „Medien“ mit ausgewählt ist.

Die Vorschauen laden die Karten über Links mit einem festen Schlüssel je Bildversion, damit der Browser sie zwischenspeichern kann. Den Schlüssel gibt Home Assistant nur angemeldeten Nutzern heraus.

## Installation

1. HACS → Benutzerdefinierte Repositories → `https://github.com/ngehlich/ha-fotowand`, Typ „Integration“.
2. „Fotowand“ installieren und Home Assistant neu starten.
3. Einstellungen → Geräte & Dienste → Integration hinzufügen → „Fotowand“.

## Umzug aus dem alten Programm

1. In der App „Fotowand“ den Reiter **Import** öffnen.
2. Unter 1. die Datei `db\kollage.db` wählen und übernehmen.
3. Unter 2. im Ordner `images` alle Dateien markieren (Strg+A) und hochladen. Zugeordnet wird über den Dateinamen.

## Entwicklung

```bash
pip install pytest-homeassistant-custom-component home-assistant-frontend pillow
pytest -q
```
