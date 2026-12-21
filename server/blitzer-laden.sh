#!/bin/bash
# Staufunk: feste Blitzer aus OpenStreetMap als EINE kleine Datei (blitzer.json).
#
# Warum: Die App fragte feste Blitzer bisher bei jeder Route bei den öffentlichen
# Overpass-Servern ab. Die fallen regelmäßig aus (am 21.12.2026 alle gleichzeitig) –
# dann gab es gar keine Blitzerwarnung. Feste Blitzer ändern sich selten, also reicht
# ein Auszug pro Woche, den die App einmal am Tag abholt und selbst durchsucht.
#
# Quelle: die Länderauszüge von Geofabrik (frei, ODbL). Jeder wird geladen, auf
# highway=speed_camera gefiltert und sofort wieder gelöscht. Ein Land, das nicht
# lädt, behält seinen Stand der Vorwoche.
#
# Lauf: sonntags 04:40 per cron (Nutzer brouter). Von Hand: sudo -u brouter /opt/brouter/blitzer-laden.sh
set -u
ZIEL=/var/www/staufunk/blitzer.json
LAGER=/var/lib/staufunk-blitzer          # je Land eine kleine Zwischendatei, bleibt liegen
GEBIETE="europe/germany europe/austria europe/switzerland europe/slovenia europe/croatia europe/italy/nord-est"

mkdir -p "$LAGER" && cd "$LAGER" || exit 1
rm -f ./*.pbf ./*.neu
for g in $GEBIETE; do
  n=$(echo "$g" | tr / _)
  if curl -sfL --retry 2 -m 3600 -o "$n.osm.pbf" "https://download.geofabrik.de/$g-latest.osm.pbf" \
     && nice -n 15 osmium tags-filter -R -O -o "$n.blitzer.pbf" "$n.osm.pbf" n/highway=speed_camera 2>/dev/null \
     && nice -n 15 osmium export -O -f geojsonseq -x print_record_separator=false \
          --geometry-types=point -o "$n.neu" "$n.blitzer.pbf" 2>/dev/null; then
    mv "$n.neu" "$n.seq"
    echo "$(date -Is) $g: $(wc -l < "$n.seq") Blitzer"
  else
    echo "$(date -Is) $g: FEHLGESCHLAGEN, alter Stand bleibt"
  fi
  rm -f "$n.osm.pbf" "$n.blitzer.pbf" "$n.neu"
done

python3 - "$ZIEL" "$LAGER" <<'PY'
import glob, json, os, sys, time
ziel, lager = sys.argv[1], sys.argv[2]
gesehen, liste = set(), []
for datei in sorted(glob.glob(os.path.join(lager, '*.seq'))):
    for zeile in open(datei, encoding='utf-8'):
        zeile = zeile.strip()
        if not zeile:
            continue
        try:
            f = json.loads(zeile)
            lon, lat = f['geometry']['coordinates'][:2]
        except Exception:
            continue
        t = f.get('properties') or {}
        schluessel = (round(lat, 5), round(lon, 5))      # Länderauszüge überlappen an der Grenze
        if schluessel in gesehen:
            continue
        gesehen.add(schluessel)
        try:
            tempo = int(str(t.get('maxspeed', '')).split()[0])
        except Exception:
            tempo = 0
        liste.append([schluessel[0], schluessel[1], tempo, str(t.get('direction', ''))[:40]])
if len(liste) < 1000:
    print('nur %d Blitzer – das stimmt nicht, alte Datei bleibt' % len(liste))
    sys.exit(1)
liste.sort()
neu = ziel + '.neu'
with open(neu, 'w', encoding='utf-8') as aus:
    json.dump({'stand': time.strftime('%Y-%m-%d'), 'quelle': 'OpenStreetMap (ODbL)', 'blitzer': liste},
              aus, separators=(',', ':'), ensure_ascii=False)
os.chmod(neu, 0o644)
os.replace(neu, ziel)
print('%s: %d Blitzer, %d KB' % (ziel, len(liste), os.path.getsize(ziel) // 1024))
PY
