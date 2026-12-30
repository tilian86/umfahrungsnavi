# Staufunk

(Der Ordner heißt noch `umfahrungsnavi` — die Adresse hängt daran.)

Auto- und Rad-Navi für eine Person. Anders als die großen Navis darf es kompromisslos
umfahren — auch durch Wohngebiete.

**Live:** https://tilian86.github.io/umfahrungsnavi/
**Prüfstand:** `?pruefstand` an die Adresse hängen — täuscht GPS vor und fährt
die Route ab. Ohne den lässt sich am Schreibtisch nichts testen.
**Prüfung:** `pruefung.html` fährt Blitzer, Baustellen, Sperrungen und Suche
automatisch ab (stumm, ohne Netz, auch headless; Ergebnis in `window.pruefErgebnis`).
Seit v63 auch die Wegwahl auf einem gedachten Netz (frei, zähfließend, Stau), das Umlenken
unterwegs, „Andere Route“ und die Ankunft: 45 Prüfungen, knapp drei Minuten. `?nur=stauWahl`
(oder `stauUnterwegs`, `andereRoute`, `nurEinWeg`, `ankunft`) fährt nur diesen Teil. Headless misst die erste
Blitzer-Prüfung nach dem Kaltstart die Ansage oft bei 200 statt 240 m — auch mit v62.

Auf dem iPhone über Safari → Teilen → „Zum Home-Bildschirm" ablegen. Dann
startet die App echt im Vollbild, ohne Adressleiste.

## Was drin ist

- Karte hell/dunkel, Standort mit Richtungskegel, Folgen-Modus
- Adresssuche mit Vorschlägen, Ziel auch per langem Druck auf die Karte
- Zwischenziele (Knopf „+ Stopp"), Ankunftszeit
- Drei *verschiedene* Routenvorschläge — Dubletten werden über die
  tatsächliche Überdeckung aussortiert, nicht über Länge und Dauer
- Abbiegebanner mit Kreisverkehr- und Autobahn-Ausfahrten und „dann sofort links"
- Blitzwarner aus OpenStreetMap, richtungsgeprüft
- Automatische Stauumfahrung nach gemessenem Zeitverlust, ohne Stau die Hauptstrecke
- „Andere Route“ während der Fahrt: bis zu drei Wege ab dem jetzigen Standort
- Großer Knopf „Beenden“ am Ziel
- Neuberechnung bei Abweichung, Bildschirm-Wachhalten

## Verkehrsdaten

| Quelle | Deckt ab | Kosten |
|---|---|---|
| **Autobahn GmbH des Bundes** | alle deutschen Autobahnen | frei, ohne Schlüssel |
| **TomTom Flow, Vektor-Kacheln** | Bundes-, Land-, Kreis-, größere Stadtstraßen | Schlüssel nötig, 200.000/Monat frei |
| TomTom Flow Segment Data | dieselben Straßen, nur einzelne Messpunkte (Rückfall) | derselbe Schlüssel, 20.000/Monat frei |

Die Autobahn-Schnittstelle ist amtlich, liefert INRIX-Daten und nennt den
Reisezeitverlust in Minuten — genau die „Riesendinger", die im Radio kommen.
Sie kennt aber nur Autobahnen.

**Für Rush-Hour-Staus in der Stadt braucht es den TomTom-Schlüssel.**
Kostenlos auf developer.tomtom.com, dann in der App unter „Mehr" eintragen.
Wichtig ist dort *Flow*, nicht *Incidents*: Incidents meldet nur, was jemand
gemeldet hat, Flow misst die tatsächliche Geschwindigkeit gegen die freie
Strecke und findet damit auch Staus, die niemand meldet.

Die Kacheln (seit v63) sind dieselben Daten, aus denen die Karte ihre roten und grünen Linien
malt, nur als Zahlen. Damit wird **jeder Vorschlag lückenlos gemessen, bevor er erscheint**
(10-km-Fahrt: 6 bis 19 Kacheln, 17 bis 75 KB, unter einer halben Sekunde; 90 bis 100 % der
Strecke haben Daten). Vorher gab es einen Messpunkt alle 800 m, nur auf der eigenen Route und
erst nach dem Losfahren — eine rote Ortsdurchfahrt fiel oft dazwischen. Kleine Wohnstraßen
misst TomTom nicht; dort gilt die gerechnete Zeit.

Die **TomTom Routing API** (fertige Route samt Live-Verkehr) ist geprüft und bewusst nicht
eingebaut: Der Schlüssel könnte es, aber die Bedingungen (Stand 01.12.2026, Ziffer 2.1) nehmen
laufende Abbiegeführung und den Einsatz im Auto ohne eigenen Vertrag aus.

Google und Waze gehen nicht: Waze hat keine öffentliche Schnittstelle, und
Googles Bedingungen verbieten es, ihre Verkehrsdaten mit fremdem Routing oder
auf einer fremden Karte zu verwenden.

## Wie die Umfahrung funktioniert

BRouter kennt den Parameter `nogos=lon,lat,radius,gewicht`. Ohne Gewicht ist
eine Zone hart gesperrt, mit Gewicht nur teuer. Das Gewicht wird aus dem
gemeldeten Zeitverlust gerechnet, damit ein dicker Stau die Route stärker
verbiegt als ein kleiner: rund 1.960 BRouter-Kosten je Stauminute, verteilt auf
die Strecke im Kreis (`MINUTE_KOSTEN` in `app.js`). BRouter rechnet davon je
Wegstück nur einen Teil an (nachgemessen 17–72 %), deshalb ist das Gewicht
bewusst eher zu hoch. Ob die vorgeschlagene Umfahrung genommen wird, entscheidet
danach ein Zeitvergleich mit dem Weg durch den Stau (Fahrzeit plus Stauminuten).
Lohnt sie nicht, sagt die App „Umfahrung lohnt sich nicht" und bleibt.

**Wann kleine Straßen?** (seit v63) Verglichen wird Fahrzeit + gemessener Zeitverlust + ein
Preis für kleine Straßen: bei freier Fahrt eine Minute je Kilometer, mit wachsendem Zeitverlust
gleitend weniger, ab 3 Minuten nur noch eine halbe (`KLEIN_PREIS…` in `app.js`). Also kein
An/Aus: frei → Hauptstrecke, rot → Seitenstraßen, sobald sie wirklich Zeit sparen. Dasselbe
steckt im Profil (`kleinmalus`: 2 normal, 1 bei Stau, 0 für den Schleichweg).

Eine Umfahrung wird gesucht ab einem Achtel der Fahrzeit, mindestens 2, höchstens 5 Minuten
(`grenzMinuten`); wer unter „Mehr“ selbst eine Zahl einstellt, bekommt genau die. Unterwegs wird
alle 2 Minuten gemessen. Gewechselt wird nur, wenn der neue Weg mindestens 1,5 Minuten und 8 %
der Restzeit spart (`umstiegsGewinn`), damit die Route nicht pendelt. Eine selbst gewählte Route
bleibt, außer dort entsteht ein neuer, deutlicher Stau.

Eine automatische Sperre hält, bis ihre eigene Stelle wieder frei gemessen ist
und seit 10 Minuten keine Meldung sie bestätigt hat (ohne Verkehrsdaten 30
Minuten). Wegen Verkehr wird höchstens alle 2 Minuten neu gerechnet — in beide
Richtungen, damit die Route nicht pendelt.

Die Routing-Maschine muss dadurch nie etwas von Verkehr wissen. Gemessen an
einer Tübinger Innenstadtstrecke mit gesperrter Hauptachse: **6,03 km mit 40 %
kleinen Straßen statt 7,58 km mit 11 %.** Er taucht also wirklich ins
Wohngebiet ab.

`profil/umfahrung.brf` ist BRouters `car-fast` mit vier zusätzlichen
Stellschrauben (`wohntempo`, `nebentempo`, `kleinmalus`, `schleichfaktor`). Auf dem eigenen
Server liegt es als `staufunk4` (`server/aufspielen.sh profil`, ältere Fassungen bleiben für
alte App-Stände liegen); zu brouter.de lädt die App es beim ersten Start selbst hoch.

## Änderungen

**v65 (30.12.2026)** — „Andere Route“ findet auch neben einer Schnellstraße etwas
(v64 war dasselbe, meldete sich aber noch als v63 und lud deshalb einmal zu viel neu):
- Zwischen Tübingen und Reutlingen lieferte der Rechner auf sechs Fragen sechsmal die B28. Jetzt
  verteuert die App dann das Mittelstück der bekannten Wege und fragt noch einmal (höchstens
  zweimal): 12,9 km in 16 Minuten, dazu 19,4 km in 26 Minuten.
- Wer eine deutlich längere Route selbst wählt und kurz von ihr abkommt, wird auf sie
  zurückgeführt, nicht auf die schnellste.

**v63 (30.12.2026)** — Hauptstrecke, wenn frei; Seitenstraßen, wenn rot:
- **Ohne Stau die normale Strecke.** Kleine Straßen kosteten bisher nichts extra: für zwei
  Sekunden Gewinn ging es durch Wohnstraßen, und die Vorschläge wurden nach gerundeten Minuten
  sortiert. Gemessen auf 13 Strecken zwischen Ortsmitten um Tübingen und Reutlingen, freie Fahrt:

  | | km | Minuten | km kleine Straßen | davon unterwegs, nicht an Start/Ziel |
  |---|---|---|---|---|
  | v62 | 193,9 | 269,8 | 9,4 | 2,3 |
  | v63 | 194,5 | 270,0 | 5,6 | 0,3 |

  Beispiel Tübingen–Mössingen: 15,0 km mit 1,5 km kleinen Straßen → 15,0 km mit 0,6 km.
- **Mit Stau weiter mitten durch.** Dieselben Strecken mit 6, 12 und 20 Minuten Stau auf der
  Hauptstrecke durchgerechnet: Fahrzeit fast wie vorher (+0,9 %), aber nur halb so viele kleine Straßen.
- **Verkehr zuerst messen:** alle Vorschläge vor dem ersten Bild, lückenlos aus den
  Verkehrs-Kacheln, danach alle 2 Minuten. Die Fahrzeit auf den Kacheln enthält den Stau.
- **„Andere Route“** während der Fahrt: bis zu drei wirklich verschiedene Wege ab hier. Die
  laufende Route bleibt samt Ansagen, bis du eine andere antippst.
- **„Beenden“** groß am Ziel: Ansagen, Verkehr, Standort, Wachhalten und Uhr aus. Nach der
  Ankunft keine Ansage und keine Neuberechnung mehr, auch nicht bei der Parkplatzsuche.
- Querformat: Abbiegetafel und Knöpfe überdecken sich nicht mehr.

**v62 (27.12.2026)** — Wo beginnt der Stau?
- „Stau“ fragt kurz nach: Hier, 1 km, 2 km oder 5 km voraus. Ohne Antwort gilt nach 5 Sekunden „Hier“;
  ein zweiter Druck bricht ab. Je weiter weg, desto länger ist das gesperrte Stück.
- Liegt eine Vollsperrung dicht am Ziel, lehnte BRouter die ganze Anfrage ab und die App lief im
  Notlauf ohne Stauumfahrung. Jetzt geht dieselbe Anfrage mit teuren statt gesperrten Zonen nochmal raus.
- Umfahrungen, die nur in der Nähe der Staustelle vorbeiführen, fallen nicht mehr durch.

**v61 (27.12.2026)** — Falsch gespeicherte Ziele, Stau zurücknehmen, Nacht von selbst:
- Ein gespeichertes Ziel mit Anschrift wird einmal gegen die Adresssuche gehalten. Liegt der
  Punkt woanders (passierte über „Hier als Favorit speichern“ mit eingetippter Adresse), fährt
  Staufunk zur Adresse und berichtigt den Favoriten. Kennt die Suche die Straße nicht, bleibt alles, wie es ist.
- „Stau“ ist ein Umschalter: zweiter Druck („Kein Stau“) führt zurück auf die normale Strecke.
  Umfahrungen mit mehr als 12 Minuten Umweg werden nicht genommen; der Stau verfällt nach 20 Minuten.
- Nachtansicht „automatisch“ nach Sonnenstand (weiter fest an oder aus stellbar).
- Untere Leiste flacher: Ankunft, Minuten und Kilometer in einer Zeile, darunter das Ziel.

**v60 (22.12.2026)** — Ziel wählen wie bei einem richtigen Navi:
- **Treffer immer mit Anschrift:** jede Zeile zeigt Symbol, Name, darunter Straße
  und Ort, rechts die Entfernung. Auch die letzten Ziele und die Zielzeile unten
  („→ Fressnapf · Hügelstraße 7, Tübingen“) führen die Anschrift.
- **Antippen = losfahren:** ein Treffer, Favorit oder letztes Ziel startet sofort
  die Fahransicht (Karte folgt, Abbiegetafel, Ankunft groß). Gibt es mehrere Wege,
  stehen die Wegkacheln noch kurz darüber und lassen sich antippen.
- **Menü → „Anderes Ziel“ / „Fahrt beenden“:** das Zielfeld kommt mit Favoriten
  und letzten Zielen zurück; die laufende Fahrt bleibt, bis etwas Neues gewählt ist.
- **Spracheingabe:** der gesprochene Satz wird aufgeräumt („Navigiere zum
  Fressnapf in Reutlingen.“ → „Fressnapf Reutlingen“) und sofort gesucht. Getrennt
  Erkanntes („Fress Napf“) wird zusammengeschrieben nachgesucht, sobald in der
  Nähe nichts liegt. „Nach Hause“, „zur Arbeit“ oder ein Favoritenname startet
  ohne Liste. Klare Meldungen: „3 Treffer – antippen zum Losfahren“, „Nichts
  gefunden für …“.
- **Stadt vor Landkreis:** „Reutlingen“ meint die Stadt; Verwaltungsgrenzen
  (Landkreis-Mittelpunkt) stehen nicht mehr in der Liste.
- Technik: `naviModus` = Route + Karte folgt (nicht mehr erst ab 12 km/h); für die
  Uhr gilt weiter `unterwegs` (einmal ≥ 12 km/h). `body.wahl` zeigt die Wegkacheln
  in der Fahransicht. Prüfstand: `_navi.sprechen('…')`, `_navi.sprachSaeubern`.

**v59 (21.12.2026)** — Oberfläche neu gestaltet und weite Strecken gründlich:
- **Gestaltung** (`stil.css` neu, `index.html` neu aufgebaut): Abbiegetafel als
  blaue Karte mit gezeichnetem Pfeil (CSS-Maske, Klassen `pfeil`/`kreis` auf
  `#banner-pfeil`), kurz vor dem Abbiegen orange. Unten eine Tafel (`#tafel`) mit
  Suche, Routen-Kacheln (Minuten groß, „an 19:54 · 15,9 km“) und Fußzeile (`#fuss`):
  Status links, „Stau umfahren“ (nur mit Route, `body.route`) und Menü rechts.
  Kartenknöpfe rund am rechten Rand (`#seite`), Tempo und Limit links. Menü mit
  Kacheln, Abschnitten und Schiebern (app.js schreibt weiter „an“/„aus“ hinein,
  CSS zeigt den Schieber). Alle Farben als Variablen: tags hell, mit Nachtansicht
  dunkel (`body.nacht`, `themaSetzen`). Alle bisherigen IDs sind geblieben.
- **Weite Strecken** (über 120 km Luftlinie): Statuszeile sagt „Weite Strecke ·
  rechne gründlich, bis 30 s …“. Bis 250 km rechnen eigener Rechner (38 s) und
  brouter.de (30 s) **gleichzeitig**, der erste gilt – kein vorschneller Rückfall
  auf den Ersatzdienst mehr. Darüber kann nur brouter.de (der eigene Rechner
  schafft Hamburg/Berlin auch in 60 s nicht – 2 Kerne, mehr Speicher hilft nicht).
  Server: `maxRunningTime` 25 → 35 s. Gemessen ab Tübingen: Frankfurt 14–18 s,
  München 12 s, Köln 23–25 s.
- **Fehler behoben:** Beim Zurückschalten von Nacht- auf Tagansicht verschwanden
  Route und Verkehrslinien (MapLibre glich den Stil ab, warf die eigenen Ebenen weg
  und meldete kein `style.load`). Jetzt `setStyle(…, { diff: false })` plus
  Sicherheitsnetz bei `idle`.
- Kilometer überall mit Komma.

**v58 (21.12.2026)** — Störung direkt am Ziel (oder am Start): BRouter lehnte die
ganze Anfrage ab („last wpt in restricted area“), die App fiel auf den Ersatzdienst
und umfuhr gar nichts mehr. Solche Zonen gehen jetzt als sehr teuer statt als gesperrt
an den Rechner (`NOGO_AM_PUNKT`) – alle anderen Störungen werden weiter umfahren.

**v57 (21.12.2026)** — Die Route steht, sobald der eigene Rechner fertig ist (unter
einer Sekunde im Nahbereich). Auf die Zusatz-Varianten von brouter.de wird nicht mehr
gewartet: Sie werden nachgetragen, wenn sie kommen – der gewählte Weg, Führung und
Ansagen bleiben dabei unberührt. Kommt gar nichts, fragt die App fünf Minuten nicht mehr.

**v56 (21.12.2026)** — Zwei Funde aus dem Live-Test von v55.
- Die fertige Route vom eigenen Rechner (0,5 s) blieb 10 s unsichtbar, weil die App auf
  die Zusatz-Varianten des überlasteten brouter.de wartete. Frist 5 s (seit v57 wird
  gar nicht mehr gewartet).
- Der Service Worker löschte beim Update ALLE fremden Cache-Lager – unter
  `tilian86.github.io` also auch die von Atemfunk & Co. Er räumt jetzt nur noch
  eigene (`un-v…`) weg.

**v55 (21.12.2026)** — Feste Blitzer vom eigenen Server. Beim Live-Test von v54 waren
alle öffentlichen Overpass-Server gleichzeitig gestört – zusammen mit dem toten atudo
hieß das: gar keine Blitzerwarnung.
- `server/blitzer-laden.sh` zieht sonntags 04:40 `highway=speed_camera` aus den
  Geofabrik-Auszügen (Deutschland, Österreich, Schweiz, Slowenien, Kroatien,
  Nordost-Italien): 10 489 Blitzer, 93 KB gepackt, als `/blitzer.json` über dieselbe
  Caddy-Seite. Ein Land, das nicht lädt, behält den Stand der Vorwoche.
- `verkehr.js` holt die Datei höchstens einmal am Tag, legt sie ins Cache-Lager
  `sf-blitzer` (der Service Worker lässt es beim Aufräumen stehen) und sucht selbst:
  250 m um die Route bzw. im Umkreis ohne Ziel. Geht ohne Netz und belastet keinen
  Gemeinschaftsserver mehr. Overpass bleibt als letzter Rückhalt.
- Caddy packt die Antworten jetzt (`encode gzip`) – auch die Routen.

**v54 (21.12.2026)** — Eigener Routenrechner. Anlass: „funktioniert nicht mit der
Verkehrslage". Die Staudaten (TomTom, Autobahn, Landesmeldungen) liefen; überlastet war
das öffentliche brouter.de (7–14 s je Anfrage oder Abbruch „killed by
thread-priority-watchdog"). Die App wartete, fiel in den Notlauf – und der kann keine
Staus umfahren.
- BRouter 1.7.11 läuft jetzt auf dem Funk-Server (`staufunk-brouter`, 127.0.0.1:17777,
  Caddy `staufunk.46-225-133-113.sslip.io`, nur für die Herkunft dieser Seite). Karten:
  zehn Kacheln Mitteleuropa, sonntags 04:10 aufgefrischt. Alles dazu liegt in `server/`.
- Der Server hat nur zwei Kerne (Hauptweg 30 km 2,6 s, 140 km 5,3 s, 170 km 14 s; vier
  Rechnungen zugleich schon bei 30 km 10–20 s). Deshalb Arbeitsteilung in `route()`:
  bis 120 km Luftlinie rechnet er Hauptweg, Vergleichsweg durch den Stau und eine
  Variante, brouter.de steuert die übrigen Varianten bei (10 s Frist). Bis 250 km zuerst
  brouter.de, der eigene als Rückhalt; darüber nur brouter.de. Ganz zuletzt der Notlauf.
- Pausen statt Dauerwarten: eigener Dienst meldet Fehler → 5 min brouter.de;
  Zeitüberschreitung oder „watchdog" → 60 s Pause (bisher kostete jede Neuberechnung
  wieder 20 s). Das Profil wird nur noch neu hochgeladen, wenn brouter.de es wirklich
  nicht mehr kennt (HTTP 500).
- Profil ändern: `EIGEN_PROFIL` und `PROFIL_VERSION` in `app.js` hochzählen, dann
  `server/aufspielen.sh profil`, erst danach ausrollen.
- Blitzer: Die alte blitzer.de-Adresse (atudo) antwortet nicht mehr, die neue Karte dort
  liegt hinter einer Zugangsprüfung. Der Ausfall wird sechs Stunden gemerkt und es geht
  sofort zu OpenStreetMap (nur feste Blitzer) – vorher hing jede Abfrage 10 s je Kachel,
  und ohne Ziel gab es gar keine Warnung. Mobile Blitzer fehlen, bis es eine neue offene
  Quelle gibt.
- `index.html` lud `verkehr.js`, `pruefstand.js` und MapLibre seit v53 mit `?v=52`,
  der Service Worker merkte sie unter `?v=53` – jetzt wieder alles gleich.

**v50 (11.10.2026)** — Apple Watch: Staufunk meldet der Funkzentrale beim Fahren,
was die Uhr zeigen und vibrieren soll (`funkNativ.uhr`, nur in der Funkzentrale und der
Werkstatt-App; im Browser und als Home-Symbol ändert sich nichts).
- **Was geht raus** (Abschnitt „Apple Watch“ in `app.js`): Stand (nächstes Manöver mit Meter,
  Straße, „danach“, Restweg und Ankunft, Stau voraus, Position, vereinfachte Strecke nur einmal
  je Strecke) und Ereignisse (Vorwarnung und Jetzt beim Abbiegen, Stau voraus, Umfahrung,
  Route neu berechnet, Blitzer, Tempolimit, Ziel). Es wird auch bei ausgeschalteter Ansage
  gemeldet – die Uhr ist ja für die Fahrt ohne Ton da. Erst unterwegs (Navi-Modus oder ab 12 km/h).
- **Wer meldet:** ist die Seite vorne, meldet sie selbst; schläft sie bei gesperrtem Bildschirm,
  meldet das Hintergrund-Navi der App (`NaviKern`) mit denselben Schwellen und denselben
  Kennungen (`<routeId>-ton3`), damit es nur einmal vibriert. Die Schwellen stehen an zwei
  Stellen (Seite und `NaviKern`) und müssen zusammen geändert werden. Das Hintergrund-Navi
  kennt Stau und Umfahrung nicht – die kommen nur von der Seite.
- **Einstellung:** unter Mehr „Apple Watch vibriert“ (nur mit Brücke sichtbar, gemerkt als `uhr`).
- **Prüfstand:** `?pruefstand&app` täuscht `funkNativ` vor und schreibt die Meldungen in
  `window.pruefApp.uhr` (`stand`, `ereignis`, `ende`).
- Version: `STAND` v50, `sw.js` `un-v50`, `?v=50`; unter Mehr steht „· Uhr-Brücke“ dahinter.

**v37 (07.10.2026)** — Versionsanzeige: ganz unten unter Mehr steht „Staufunk v37“
(`STAND` in app.js), in der Werkstatt-App zusätzlich deren Bau-Stand (`funkNativ.stand`).
Bei jeder neuen Fassung `STAND`, alle `?v=` und `VERSION` in sw.js gemeinsam hochzählen.

**v36 (06.10.2026)** — nach der ersten Testfahrt (Rottenburg):
- **Navigationsmodus:** Beim Fahren verschwinden Zielfeld, Vorschlagskacheln und
  Stoppliste (`naviModusPruefen`, Klasse `navi` am body). Unten bleiben
  Ankunftszeile und Knöpfe; ein Tipp auf die Ankunftszeile holt alles für 15 s
  zurück, „Übersicht“ sowieso.
- **GPS-Sprünge:** grobe Funkzellen-Schätzungen (±50 m+, solange vor < 15 s eine
  gute Position kam), Sprünge über 250 km/h und alte Positionen (> 15 s) werden
  verworfen (`positionTaugt`); Fahne „GPS ungenau – Position gehalten“. Auf der
  Route rastet der Punkt auf die Linie ein (nur Anzeige). Dauerhaft ±300 m+ →
  Hinweis auf „Genauer Standort“.
- **Tempo/Richtung aus der Bewegung**, wenn das iPhone keins meldet – sonst
  blieben die Vorschläge stehen (alternativenRaeumen braucht ≥ 12 km/h).
- **Straßennamen:** OSRM bekommt Stützpunkte entlang unserer Route
  (`stuetzpunkte`, `waypoints=0;n`, Mitte von Abschnitten ≥ 40 m mit Richtung) und
  fährt damit denselben Weg – vorher fehlten die Namen überall, wo OSRM anders
  gefahren wäre. Klappt das nicht, wie früher ohne Stützpunkte.
- **Fahrt überlebt Neuladen** (`fahrtMerken`/`fahrtHolen`, Speicher `un-fahrt`,
  30 Min ohne Fahrt → vergessen). Ohne gemerkte Fahrt beendet die Seite beim Start
  eine noch laufende Hintergrund-Navi der App.
- Einstellungen: „📋 Hintergrund-Protokoll“ (nur in der Werkstatt-App) zeigt und
  kopiert das Fahrtenbuch der App-Navi.

**v34 (06.10.2026)** — Code-Review und Hintergrund-Navi:
- Blitzer kommen jetzt über die ganze Strecke: vorher nur für die ersten 25 km,
  jetzt wird unterwegs nachgeladen.
- Fahrtrichtung beim Rangieren und Rückwärtsfahren: unter 4 m/s auf der Route
  zählt die Richtung der Strecke, nicht der wackelige GPS-Kurs.
- Neuberechnung unterwegs übergibt BRouter die Fahrtrichtung (`heading`), damit
  die neue Route nicht hinter einem beginnt.
- Spurhinweis („links einordnen") nur, wenn wirklich nicht alle Spuren passen.
- „auf die Am Stadtgraben" → „auf Am Stadtgraben" (Straßennamen mit Präposition).
- Blitzer wurden nach einer Neuberechnung doppelt angesagt.
- **Werkstatt-App:** Wer Staufunk als Kachel in der Werkstatt-App nutzt, bekommt
  die Ansagen auch bei gesperrtem Bildschirm. Staufunk schickt der App dafür die
  Route samt Ansagetexten (`funkNativ.navi`), die App fährt mit eigenem GPS mit
  (Code: `zentrale-ios/Zentrale/Web/NaviKern.swift`). Die Schwellen und Texte
  stehen an beiden Stellen: **Ändern in `bannerAktualisieren`, `blitzPruefen`,
  `abweichungPruefen`, `tempoEcke` oder `osrmHinweise` → dort nachziehen.**
  Als Web-App oder im Browser ändert sich nichts.

**v30 (24.09.2026)** — Fehler aus dem Code-Review behoben:
- Umfahrung hält: Sperren fielen nach 1,5 s wieder weg, die Route kehrte
  mitten in den Stau zurück. Jetzt erst, wenn der Stau selbst weg ist.
- Sperrgewicht neu geeicht (war rund 160-mal zu hoch) und Zeitvergleich:
  Umweg nur, wenn er schneller ist als der Weg durch den Stau.
- Autobahn-Ausfahrten und „halten" werden gezeigt und angesagt
  („rechts halten – Ausfahrt").
- iOS: das erste Tippen gibt die Sprachausgabe frei (vorher stumm).
- Abbiegebanner misst den Weg entlang der Strecke statt Luftlinie.
- Fallen Verkehrsdaten aus, steht das da — nicht mehr „Freie Fahrt".
- Zeitlimits für alle Verkehrsabrufe; Service Worker nimmt nach 3 s den Cache.
- Autobahn-Kennungen folgen der angetippten Routen-Kachel.

## Dateien

| Datei | Zweck |
|---|---|
| `index.html` | Vollbild-PWA |
| `app.js` | Oberfläche, Routing, Abbiegeführung |
| `verkehr.js` | Verkehrsdaten, Blitzer, Straßenkennungen |
| `pruefstand.js` | GPS-Attrappe, nur bei `?pruefstand` aktiv |
| `pruefung.html` | automatische Testfahrten auf dem Prüfstand |
| `profil/umfahrung.brf` | eigenes BRouter-Auto-Profil |
| `server/` | eigener Routenrechner auf dem Funk-Server: Dienst, Caddy-Seite, Karten-Skript, `aufspielen.sh` |
| `sw.js` | Service Worker — **Version bei jeder Änderung hochzählen** |
| `STRATEGIE.md` | Warum es so gebaut ist, mit Messprotokoll |
