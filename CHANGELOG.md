# Änderungen

## 1.1.0

- Import auch per Skript: `fotowand/import_token` (nur Admins) liefert einen Schlüssel, mit dem `/api/fotowand/import/db` und `/api/fotowand/import/bild` drei Stunden lang ohne Login-Header angenommen werden, z. B. per `curl -F file=@bild.jpg`.

## 1.0.0

- Erste Version: Seitenleisten-App mit Wand, Filtern, Editor (Hochladen, Ausschnitt, Drehen, Angaben), Personen, Statistik und Import aus dem alten PyQt-Programm.
- Karten `custom:fotowand-card` (ganze Wand) und `custom:fotowand-rueckblick-card` („Heute vor X Jahren“).
- Daten in `/config/.storage/fotowand`, Fotos unter `/media/fotowand`.
