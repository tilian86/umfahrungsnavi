#!/bin/bash
# Staufunk: Server-Teile des eigenen Routenrechners auf den Funk-Server bringen.
#
#   server/aufspielen.sh profil   – profil/umfahrung.brf als profiles2/<EIGEN_PROFIL>.brf ablegen
#   server/aufspielen.sh alles    – zusätzlich Dienst, Caddy-Seite, Karten- und Blitzer-Skript und cron
#
# Das Profil trägt den Namen aus app.js (EIGEN_PROFIL, z. B. staufunk4). Bei jeder
# Änderung an umfahrung.brf dort UND bei PROFIL_VERSION hochzählen, dann "profil"
# aufspielen und erst danach die App ausrollen – BRouter liest ein Profil unter
# gleichem Namen nicht sicher neu ein, und alte App-Fassungen brauchen das alte noch.
set -euo pipefail
cd "$(dirname "$0")/.."
K="$HOME/.ssh/funk-server"; Z="root@46.225.133.113"
NAME=$(grep -o "EIGEN_PROFIL = '[a-z0-9]*'" app.js | cut -d"'" -f2)
[ -n "$NAME" ] || { echo "EIGEN_PROFIL in app.js nicht gefunden"; exit 1; }

scp -q -i "$K" profil/umfahrung.brf "$Z:/opt/brouter/brouter-1.7.11/profiles2/$NAME.brf"
ssh -i "$K" "$Z" "chown brouter: /opt/brouter/brouter-1.7.11/profiles2/$NAME.brf"
echo "Profil liegt als $NAME.brf auf dem Server"

if [ "${1:-profil}" = "alles" ]; then
  scp -q -i "$K" server/staufunk-brouter.service "$Z:/etc/systemd/system/staufunk-brouter.service"
  scp -q -i "$K" server/staufunk.caddy "$Z:/etc/caddy/sites/staufunk.caddy"
  scp -q -i "$K" server/karten-laden.sh "$Z:/opt/brouter/karten-laden.sh"
  scp -q -i "$K" server/blitzer-laden.sh "$Z:/opt/brouter/blitzer-laden.sh"
  scp -q -i "$K" server/cron-staufunk-brouter "$Z:/etc/cron.d/staufunk-brouter"
  # Erstaufbau auf einem neuen Server zusätzlich: apt install osmium-tool openjdk-21-jre-headless,
  # mkdir /var/www/staufunk /var/lib/staufunk-blitzer (Besitzer brouter), dann blitzer-laden.sh einmal von Hand.
  ssh -i "$K" "$Z" 'chmod +x /opt/brouter/karten-laden.sh /opt/brouter/blitzer-laden.sh && chmod 644 /etc/cron.d/staufunk-brouter &&
    systemctl daemon-reload && systemctl restart staufunk-brouter &&
    caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && systemctl reload caddy && echo "Dienst und Caddy neu geladen"'
fi

# Probe: kurze Strecke in Tübingen muss in wenigen Sekunden kommen
curl -s -m 30 -o /dev/null -w "Probe: HTTP %{http_code} in %{time_total}s\n" -H "Origin: https://tilian86.github.io" \
  "https://staufunk.46-225-133-113.sslip.io/brouter?lonlats=9.05,48.52|9.21,48.49&profile=$NAME&alternativeidx=0&format=geojson"
