#!/bin/bash
# Kartendaten für den eigenen Staufunk-Routenrechner (BRouter). Lädt nur, was sich geändert hat.
# Läuft sonntags 04:10 per cron (/etc/cron.d/staufunk-brouter); Mitteleuropa von Frankreich bis Ungarn, Dänemark bis Mittelitalien.
cd /opt/brouter/segments4 || exit 1
neu=0
for t in E5_N45 E5_N50 E10_N45 E10_N50 E0_N45 E0_N50 E15_N45 E15_N50 E5_N40 E10_N40; do
  curl -sfL -m 1800 -z "$t.rd5" -o "$t.rd5.neu" "https://brouter.de/brouter/segments4/$t.rd5"
  if [ -s "$t.rd5.neu" ]; then mv "$t.rd5.neu" "$t.rd5"; echo "$(date +%F\ %T) $t neu"; neu=1; else rm -f "$t.rd5.neu"; fi
done
chown -R brouter: /opt/brouter/segments4
# Neue Karten liest der Dienst erst nach einem Neustart sicher ein
[ "$neu" = 1 ] && [ "$1" != "--ohne-neustart" ] && systemctl restart staufunk-brouter
exit 0
