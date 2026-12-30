/* Umfahrungsnavi.
 *
 * Auto-Navi für eine Person. Anders als die grossen Navis darf es
 * kompromisslos durch Wohngebiete führen.
 *
 * Dienste:
 *   CARTO       Kartenbilder, hell und dunkel          — frei
 *   BRouter     Routing, Sperrzonen, Abbiegehinweise   — frei
 *   Nominatim   Adresssuche                            — frei
 *   Autobahn    amtliche Staumeldungen (INRIX)         — frei, ohne Schlüssel
 *   TomTom      Verkehrsfluss abseits der Autobahn     — Schlüssel nötig
 *   Overpass    feste Blitzer, Strassenkennungen       — frei
 *
 * Der Kern steckt in `sperren`: BRouter kennt `nogos`, mit dem sich Bereiche
 * verteuern lassen. Das Gewicht wird aus dem gemeldeten Zeitverlust gerechnet
 * (siehe `gewichtAus`), damit ein dicker Stau die Route stärker verbiegt als
 * ein kleiner. Die Routing-Maschine muss dadurch nie etwas von Verkehr wissen.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------ Grundwerte */
  // Mit ?v= in index.html und VERSION in sw.js zusammen hochzählen; steht unter Mehr.
  var STAND = 'v63';
  var BROUTER = 'https://brouter.de/brouter';
  // Eigener Routenrechner auf dem Funk-Server (seit v54, 21.12.2026). Das
  // oeffentliche brouter.de war ueberlastet: 7 bis 14 s je Anfrage oder
  // Abbruch ("killed by thread-priority-watchdog") - dann lief die App im
  // Notlauf, und der kann keine Staus umfahren. Der eigene Rechner antwortet
  // in 1 bis 6 s und drosselt nicht. Er nimmt nur Anfragen dieser Seite an
  // (Caddy prueft die Herkunft). Karten: Mitteleuropa.
  //
  // Der Server hat nur zwei Kerne (gemessen 21.12.2026: Hauptweg allein
  // 30 km 2,6 s, 80 km 4,8 s, 140 km 5,3 s, 170 km 14 s; VIER Rechnungen
  // gleichzeitig schon bei 30 km 10 bis 20 s). Deshalb die Arbeitsteilung:
  // - bis EIGEN_NAH km Luftlinie rechnet er Hauptweg, Vergleichsweg durch den
  //   Stau und EINE Variante; die uebrigen Varianten steuert brouter.de bei
  //   (kommen sie nicht rechtzeitig, gibt es eben weniger Auswahl).
  // - bis EIGEN_WEIT zuerst brouter.de, der eigene nur als Rueckhalt
  //   (Hauptweg + Vergleichsweg) - immer noch besser als der Notlauf, der
  //   keine Staus umfahren kann.
  // - darueber wie bis v53 nur brouter.de, dann Notlauf.
  var BROUTER_EIGEN = 'https://staufunk.46-225-133-113.sslip.io/brouter';
  // = profil/umfahrung.brf, liegt auf dem Server als profiles2/staufunk4.brf.
  // Bei jeder Aenderung am Profil: Datei unter neuem Namen aufspielen
  // (server/aufspielen.sh) und hier mitzaehlen.
  var EIGEN_PROFIL = 'staufunk4';
  var EIGEN_NAH = 120, EIGEN_WEIT = 250;
  var EIGEN_PAUSE = 5 * 60 * 1000;      // Dienst meldet Fehler: so lange brouter.de
  // Zeitueberschreitung kann auch ein Funkloch sein - nur kurz aussetzen,
  // damit nicht jede Neuberechnung wieder die volle Wartezeit kostet.
  var KURZPAUSE = 60 * 1000;
  var PROFIL_DATEI = 'profil/umfahrung.brf';
  var ERSATZPROFIL = 'car-fast';        // falls der Upload scheitert

  // Umrechnung Zeitverlust -> Sperrgewicht. Das Gewicht einer BRouter-Sperre
  // sind Kosten JE METER im Kreis. Eine Minute Fahrt kostet im Mittel rund
  // 1.960 Kosteneinheiten (gemessen Tuebingen -> Filderstadt: 44.149 fuer
  // 22,5 min, die Umfahrung 17.760 mehr fuer 10,9 min mehr).
  //   Gewicht = Stauminuten x 1.960 / (2 x Radius x ANRECHNUNG)
  // ANRECHNUNG: BRouter rechnet nicht die ganze Strecke im Kreis an, sondern
  // je Wegstueck zwischen zwei Kreuzungen nur den letzten Abschnitt im Kreis
  // (Quelltext OsmPath/RoutingContext, nachgemessen 24.09.2026: B27 17-44 %,
  // A8 63-72 %). Mit vollen 2 x Radius blieb ein 17-Minuten-Stau ungemieden,
  // obwohl die Umfahrung nur 10,9 min mehr kostet. Gerechnet wird deshalb mit
  // einem Viertel - lieber schlaegt BRouter eine Umfahrung zu viel vor: ob sie
  // genommen wird, entscheidet danach der Zeitvergleich mit dem Weg durch den
  // Stau (siehe route()).
  // Frueher: 800 je Minute ohne Vergleich - jeder kleine Stau wurde umfahren,
  // auch mit 20 Minuten Umweg.
  var MINUTE_KOSTEN = 1960;
  var ANRECHNUNG = 0.25;
  // Von Hand gesetzte Sperren ("Stau hier", "Weiche aus"): da will der Fahrer
  // nicht durch. Sie wiegen deshalb wie ein 30-Minuten-Stau.
  var HAND_MINUTEN = 30;

  // Kleine Strassen (Wohnstrassen, schmale Ortsverbindungen, Wirtschaftswege)
  // kosten bei der Wahl einen Zuschlag je Kilometer - bei freier Fahrt eine
  // volle Minute, mit wachsendem Stau auf der Hauptstrecke bis hinab zur
  // Haelfte (v63, Florian 30.12.2026: „Der schickt mich jetzt lauter kleine
  // Strassen … wenn kein Stau ist, kann ich ja auch die normale Strecke
  // fahren“). Kein Schalter, sondern ein gleitender Preis: Eine Nebenstrasse
  // muss sich lohnen, und je voller die Hauptstrecke, desto eher tut sie es.
  // Dasselbe Mass steckt im Profil (`kleinmalus`, siehe kleinMalus()).
  var KLEIN_PREIS = 1, KLEIN_PREIS_STAU = 0.5, KLEIN_STAU_VOLL = 3;

  // Eingebauter TomTom-Schluessel als Voreinstellung. Bewusste Entscheidung:
  // Gratis-Schluessel ohne hinterlegte Zahlungsdaten - schlimmstenfalls
  // verbraucht ein Fremder das Freikontingent, mehr kann nicht passieren.
  // Dafuer funktioniert der Stadtverkehr auf jedem Geraet sofort, auch nach
  // dem Neuanlegen der Homescreen-Kachel (iOS gibt der App dann einen
  // frischen, leeren Speicher - daran gingen die Schluessel bisher verloren).
  // Im TomTom-Portal sollte der Schluessel auf tilian86.github.io
  // eingeschraenkt werden, dann ist auch das Kontingent geschuetzt.
  // Ein selbst eingetragener Schluessel (Mehr -> TomTom) geht immer vor.
  var TOMTOM_STANDARD = 'XRnLd3ee3n7JpJG3ZzcDKTWLUybljt3A';

  // Stadtmodus. `vmax` deckelt die Rechengeschwindigkeit auf allen Strassen.
  // Bei 130 ist die Bundesstrasse dem 30er-Wohngebiet dreifach ueberlegen -
  // dann flieht die Route bei Stau lieber 4 km ueber die B27, statt 500 m
  // durch Nebenstrassen zu schleichen. Bei 50 schrumpft der Vorsprung auf das
  // Anderthalbfache, und der Schleichweg gewinnt.
  //
  // Gemessen quer durch Tuebingen mit Stau auf der Hauptachse:
  //   vmax 130 -> 7,96 km, 23 % kleine Strassen, 1,5 km auf der B27
  //   vmax  50 -> 6,91 km, 61 % kleine Strassen,   0 m auf der B27
  // Ohne Stau aendert vmax so gut wie nichts (3,77 gegen 3,85 km).
  //
  // Auf Langstrecke waere das fatal (Stuttgart-Karlsruhe: 138 statt 65 min),
  // deshalb nur bei kurzen Fahrten - da ist ein Hochgeschwindigkeitsumweg
  // ohnehin selten die Antwort.
  var STADT_VMAX = 50;
  var STADT_BIS_KM = 15;

  // Die drei Radvorschlaege. Alle drei sind Standardprofile auf brouter.de,
  // es muss nichts hochgeladen werden. Reihenfolge egal - sortiert wird
  // spaeter nach Fahrzeit.
  var RAD_PROFILE = [
    { profil: 'trekking', marke: 'Standard' },                // asphaltnah, gemuetlich
    { profil: 'gravel', marke: 'Feldweg' },                   // befestigte Wirtschaftswege
    { profil: 'fastbike-lowtraffic', marke: 'ruhig' }         // Asphalt, wenig Verkehr
  ];

  // Vektorkarten statt Rasterbilder: MapLibre rendert selbst. Dadurch bleiben
  // Strassennamen auch bei gedrehter Karte aufrecht, die Fahransicht bekommt
  // echte Perspektive, und der Nachtstil ist ein richtiger Stil statt eines
  // CSS-Filters. Beide Quellen sind offen und ohne Schluessel.
  var STILE = {
    tag:   { url: 'https://tiles.openfreemap.org/styles/liberty', hg: '#eae6e0' },
    nacht: { url: 'https://tiles.versatiles.org/assets/styles/eclipse/style.json', hg: '#101418' }
  };
  var QUELLE = '© OpenStreetMap · OpenFreeMap · VersaTiles · BRouter · Autobahn GmbH';

  /* ------------------------------------------------------------------ Zustand */
  var karte;
  var ichMarke, ichKreis, zielMarke = null, stoppMarken = [], blitzMarken = [];
  var standort = null, kurs = null, ziel = null, zielName = '';
  var stopps = [];                       // [{ort:[lat,lon], name:''}]
  var varianten = [], variante = 0;
  // Der Weg, der einfach durch den Stau fuehrt - Massstab fuer die
  // gesparten Minuten in der Stoerfahne.
  var vergleichsweg = null;
  // Was der Fahrer zuletzt SELBST gewaehlt hat. Ohne das springt jede
  // Neuberechnung zurueck auf Vorschlag 1 - die Wahl wirkte "verselbstaendigt".
  var variantenWunsch = null;
  // Hat der Fahrer eine Route bewusst angetippt, wirft die Automatik sie nicht
  // wieder um - ausser dort entsteht NEUER Stau. { stau: Minuten bei der Wahl }
  var wunschFest = null;
  // Zaehlt jede Aenderung der Verkehrslage; daran haengen die Zwischenwerte in zeit()
  var lageNr = 0;
  // „Andere Route“ waehrend der Fahrt: { liste, bis }, siehe routenAuswahl()
  var angebot = null, angebotLauf = 0;
  // Ziel erreicht: keine Neuberechnung, keine Ansage mehr. `ruhe`: Fahrt
  // beendet, Standort und Bildschirm-Wachhalten aus (fahrtBeenden)
  var angekommen = false, ruhe = false;
  var hinweise = [], gesagt = {}, letzterText = '';
  var routePunkte = [], routeRefs = [], blitzer = [];
  // Baustellen und Hindernisse entlang der Route: NUR zum Ansagen. Eigener
  // Kanal, nie in `sperren` - dort wird jeder Eintrag zum Nogo.
  var hindernisse = [], hindMarken = [], hindGesagt = {};
  var sperren = [];                      // {ort,radius,gewicht,hart,text,quelle,kreis}
  var folgen = true, sprache = false, nacht = false;
  var musikWeiter = true;                // Ansage ueber die Musik, siehe tonSitzung()
  var blitzWarnen = true, verkehrAn = true, stoppmodus = false, staumodus = false;
  var schwelle = 0;                      // Minuten Zeitverlust, 0 = automatisch (grenzMinuten)
  var stadtmodus = 'auto';               // 'auto' | 'an' | 'aus'
  var tomtomKey = '';
  var profilId = null;
  var profilNeuVersucht = false;
  var brouterGrund = '';
  // Wenn BRouter drosselt, hilft weiteres Anklopfen nicht - es verlaengert
  // die Sperre eher. Deshalb Pause einlegen und solange den Ersatzdienst
  // nehmen. Nach Ablauf wird beim naechsten Routing wieder BRouter versucht.
  var brouterPauseBis = 0;
  var eigenPauseBis = 0;
  // brouter.de hat die Zusatz-Varianten nicht rechtzeitig geliefert: fuenf Minuten
  // nicht mehr darauf warten (der Rueckhalt fuer den Hauptweg bleibt davon unberuehrt).
  var fremdLahmBis = 0;
  var rechnerOhne = null;               // im selben Anlauf schon gescheiterte Rechner
  var BROUTER_PAUSE = 10 * 60 * 1000;
  var abseitsZaehler = 0, letzteNeu = 0, laeuft = 0;
  var vorschlagTimer = null, letzteSuche = 0, sucheGesprochen = null;
  var verkehrTimer = null, letzterVerkehr = 0, verkehrLaeuft = false;
  var schleichErzwingen = false;
  var alternativenGewuenscht = false;
  var letzteVerkehrsRoute = 0, bremsTimer = null, verkehrsAnlass = false;
  var gerechneteNogos = null;            // Sperren, mit denen die Route gerechnet ist
  var verkehrLuecke = '';                // Quellen, die zuletzt nichts geliefert haben
  var fahrmodus = false, drehung = 0, zoomStufe = 0, zoomFest = 0, tempoKmh = 0;
  var kumWeg = [], limitAktuell = null, limitGesagt = null, limitGesagtUm = 0;
  var abschnitte = null;                 // strassenArten() der gewaehlten Route
  // Strassennamen kommen von OSRM (BRouter kennt keine), siehe strassenLaufBauen()
  var strassenLauf = null;
  // Standort-Wachhund: iOS laesst watchPosition nach App-Wechsel (Spotify)
  // oder Bildschirmsperre manchmal still einschlafen - dann kommt keine
  // Position mehr und die Karte "haengt", obwohl man faehrt. Nach GPS_STILL
  // ohne Meldung wird das angezeigt und die Abfrage neu gestartet.
  var GPS_STILL = 10000;
  var gpsId = null, letzteMeldung = 0, gpsNeustart = 0, genauigkeit = 0;
  // Beim Fahren rastet Folgen von selbst wieder ein, wenn die Karte so lange
  // nicht beruehrt wurde. Vorher blieb es nach jedem Verschieben, nach
  // "Übersicht" oder der Stoerfahne fuer immer aus.
  var WIEDER_FOLGEN = 20000;
  var kartenBeruehrt = 0, fingerAufKarte = false;
  // Nach einer Berechnung mit mehreren Vorschlaegen bleiben die so lange
  // stehen; danach raeumt die Fahrt sie weg (alternativenRaeumen)
  var auswahlBis = 0;
  var verkehrKarteAn = true;
  var modus = 'auto';                    // 'auto' | 'rad'
  var feldwegeFrei = false, schotterOk = false;

  // fetch mit Zeitlimit. Ohne das bleibt eine Anfrage bei stehender
  // Mobilverbindung fuer immer offen, die Promise-Kette settled nie und die
  // Statuszeile klebt auf "Berechne Route ...".
  function hol(url, ms, opt) {
    if (!window.AbortController) return fetch(url, opt);
    var ab = new AbortController();
    var uhr = setTimeout(function () { ab.abort(); }, ms || 15000);
    var o = {};
    for (var k in (opt || {})) o[k] = opt[k];
    o.signal = ab.signal;
    return fetch(url, o)
      .then(function (r) { clearTimeout(uhr); return r; },
            function (e) { clearTimeout(uhr); throw e; });
  }

  function $(id) { return document.getElementById(id); }
  var infoStand = 0;
  function info(t) { $('status').textContent = t; infoStand = Date.now(); }
  function merken(k, v) { try { localStorage.setItem('un-' + k, v); } catch (e) {} }
  function geholt(k, ers) {
    try { var v = localStorage.getItem('un-' + k); return v === null ? ers : v; }
    catch (e) { return ers; }
  }

  /* --------------------------------------------------------------- Geometrie */
  var abstand = window.Verkehr.abstand;
  // Intern rechnet alles in [lat, lon]; MapLibre will [lon, lat].
  function m(p) { return [p[1], p[0]]; }
  function kreisPolygon(ort, radius) {
    var ecken = [], t = Math.PI / 180;
    for (var i = 0; i <= 40; i++) {
      var w = i / 40 * 2 * Math.PI;
      ecken.push([ort[1] + radius * Math.sin(w) / (111320 * Math.cos(ort[0] * t)),
                  ort[0] + radius * Math.cos(w) / 110540]);
    }
    return ecken;
  }
  // Lot von p auf die Strecke a-b: Abstand in Metern und Anteil t (0 = a,
  // 1 = b). Grob gerechnet; für "bin ich noch auf der Route" genau genug.
  function lot(p, a, b) {
    var kx = 111320 * Math.cos(p[0] * Math.PI / 180), ky = 110540;
    var px = (p[1] - a[1]) * kx, py = (p[0] - a[0]) * ky;
    var bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky;
    var l2 = bx * bx + by * by;
    var t = l2 ? Math.max(0, Math.min(1, (px * bx + py * by) / l2)) : 0;
    var dx = px - t * bx, dy = py - t * by;
    return { d: Math.sqrt(dx * dx + dy * dy), t: t };
  }
  function punktZuStrecke(p, a, b) { return lot(p, a, b).d; }

  // Wie viele Meter eines Linienzugs im Kreis um c liegen. (BRouter selbst
  // rechnet davon nur einen Teil an, siehe MINUTE_KOSTEN.)
  function streckeImKreis(koord, c, r) {
    var kx = 111320 * Math.cos(c[0] * Math.PI / 180), ky = 110540, summe = 0;
    for (var i = 1; i < koord.length; i++) {
      var ax = (koord[i - 1][1] - c[1]) * kx, ay = (koord[i - 1][0] - c[0]) * ky;
      var dx = (koord[i][1] - c[1]) * kx - ax, dy = (koord[i][0] - c[0]) * ky - ay;
      var aa = dx * dx + dy * dy;
      if (!aa) continue;
      var bb = 2 * (ax * dx + ay * dy), cc = ax * ax + ay * ay - r * r;
      var disk = bb * bb - 4 * aa * cc;
      if (disk <= 0) continue;
      var w = Math.sqrt(disk);
      var t1 = Math.max(0, (-bb - w) / (2 * aa)), t2 = Math.min(1, (-bb + w) / (2 * aa));
      if (t2 > t1) summe += (t2 - t1) * Math.sqrt(aa);
    }
    return summe;
  }
  function abstandZurRoute(ll) {
    if (!routePunkte.length) return 0;
    var min = Infinity;
    for (var i = 1; i < routePunkte.length; i++) {
      var d = punktZuStrecke(ll, routePunkte[i - 1], routePunkte[i]);
      if (d < min) min = d;
    }
    return min;
  }
  // Index des nächstgelegenen Routenpunkts - damit lässt sich unterscheiden,
  // was noch vor einem liegt und was schon hinter einem.
  function routenIndex(ll) {
    var best = Infinity, k = 0;
    for (var i = 0; i < routePunkte.length; i++) {
      var d = abstand(ll, routePunkte[i]);
      if (d < best) { best = d; k = i; }
    }
    return k;
  }

  // Wie weit bin ich auf der Route schon gekommen (Meter ab Routenanfang)?
  // Lot auf den naechsten Abschnitt - gesucht zuerst rund um die letzte
  // Position. Sonst springt die Zuordnung dort, wo die Route dicht an sich
  // selbst vorbeifuehrt (Serpentinen, Rampen, Hin- und Rueckweg), und die
  // Abbiegehinweise kaemen in falscher Reihenfolge.
  // Dazu kostet jeder Meter Sprung entlang der Strecke 0,1 m Abstand: mit
  // 15 m GPS-Streuung lag ein spaeterer Abschnitt sonst oft "naeher" - an
  // einer Wende sprang der Fortschritt 400 m vor und der Banner uebersprang
  // zwei Hinweise.
  var lotIdx = -1, lotS = 0, lotMerk = { ll: null, r: null, p: null };
  function lotAufStrecke(ll) {
    var n = routePunkte.length;
    if (n < 2 || kumWeg.length !== n) return null;
    // Banner, Fahrtzeile und Temposchild fragen fuer dieselbe Position
    if (ll === lotMerk.ll && routePunkte === lotMerk.r && lotIdx >= 0) return lotMerk.p;
    function suche(von, bis, stetig) {
      var best = null;
      for (var i = Math.max(1, von); i <= Math.min(n - 1, bis); i++) {
        var l = lot(ll, routePunkte[i - 1], routePunkte[i]);
        var s = kumWeg[i - 1] + l.t * (kumWeg[i] - kumWeg[i - 1]);
        var wert = l.d + (stetig ? Math.abs(s - lotS) * 0.1 : 0);
        if (!best || wert < best.wert) best = { wert: wert, d: l.d, i: i, s: s };
      }
      return best;
    }
    var treffer = null;
    if (lotIdx > 0) {
      var von = lotIdx, bis = lotIdx;
      while (von > 1 && kumWeg[lotIdx] - kumWeg[von - 1] < 300) von--;
      while (bis < n - 1 && kumWeg[bis] - kumWeg[lotIdx] < 3000) bis++;
      treffer = suche(von, bis, true);
      if (treffer && treffer.d > 60) treffer = null;
    }
    if (!treffer) {
      // Neu einrasten (neue Route, lange Luecke): unter den fast gleich
      // nahen Abschnitten der frueheste - nach einer Neuberechnung steht man
      // am Anfang der Strecke, nicht auf ihrem Rueckweg.
      var nah = suche(1, n - 1, false);
      treffer = nah;
      for (var i = 1; i < nah.i; i++) {
        var l = lot(ll, routePunkte[i - 1], routePunkte[i]);
        if (l.d <= nah.d + 20) {
          treffer = { d: l.d, i: i, s: kumWeg[i - 1] + l.t * (kumWeg[i] - kumWeg[i - 1]) };
          break;
        }
      }
    }
    lotIdx = treffer.i;
    lotS = treffer.s;
    lotMerk = { ll: ll, r: routePunkte, p: { s: treffer.s, d: treffer.d, idx: treffer.i } };
    return lotMerk.p;
  }
  function uhrzeit(minutenSpaeter) {
    var d = new Date(Date.now() + minutenSpaeter * 60000);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  /* ------------------------------------------------------- Fahransicht */
  // Fahrtrichtung oben, Perspektive, Standort im unteren Drittel, Zoom nach
  // Tempo. MapLibre kann das alles nativ (bearing, pitch, padding) - der
  // fruehere CSS-Rotations-Umbau des Kartenbehaelters ist damit weg.
  // Kamerafahrt - aber nur, wenn die Seite sichtbar ist. Im Hintergrund
  // pausiert der Browser die Animationsschleife, easeTo kaeme nie an und die
  // Kamera bliebe irgendwo haengen. Dann lieber sofort springen.
  function kamera(zielwerte) {
    if (document.hidden) karte.jumpTo(zielwerte);
    else karte.easeTo(zielwerte);
  }

  function fahrmodusAnwenden() {
    fahrmodus = !!(ziel && folgen);
    if (!fahrmodus) kamera({ bearing: 0, pitch: 0, padding: { top: 0 }, duration: 500 });
    naviModusPruefen();
  }

  // Navigationsmodus: Beim Fahren braucht es kein Zielfeld, keine
  // Vorschlagskacheln und keine Stoppliste - die nahmen ein Drittel des
  // Bildschirms. Unten bleiben Ankunftszeile und Knoepfe. Alles kommt wieder
  // mit "Übersicht" (Folgen aus), nach einer Neuberechnung mit Auswahl
  // (auswahlBis) oder mit einem Tipp auf die Ankunftszeile (NAVI_OFFEN lang).
  // Einmal losgefahren bleibt er an, auch an der Ampel.
  var naviModus = false, naviOffenBis = 0, NAVI_OFFEN = 15000, modusTimer = null;
  var unterwegs = false;           // einmal ueber 12 km/h gewesen (fuer die Uhr)
  // Seit v60 beginnt die Fahransicht sofort, wenn ein Ziel gewaehlt ist und
  // die Karte folgt - nicht erst ab 12 km/h (Florian 22.12.2026: antippen,
  // einloggen, losfahren). Die Wegkacheln stehen waehrend auswahlBis auch in
  // der Fahransicht (body.wahl); das Zielfeld kommt ueber Menue > "Anderes
  // Ziel", die Ankunftszeile oder die Übersicht zurueck.
  function naviModusPruefen() {
    var jetzt = Date.now();
    naviModus = !!(fahrmodus && ziel && routePunkte.length);
    unterwegs = !!(ziel && routePunkte.length && (unterwegs || tempoKmh >= 12));
    if (angebot && jetzt >= angebot.bis) { angebotZu(); return; }   // ruft hierher zurueck
    var wahl = varianten.length > 1 && jetzt < auswahlBis;
    document.body.classList.toggle('navi', naviModus && jetzt >= naviOffenBis && !stoppmodus);
    document.body.classList.toggle('wahl', wahl);
    document.body.classList.toggle('waehlt', !!angebot);
    // Im Stand kommt kein GPS-Takt, der neu prueft: selbst wecken, wenn die
    // Auswahlzeit oder das offene Zielfeld ablaeuft
    clearTimeout(modusTimer);
    var bis = [auswahlBis, naviOffenBis, angebot ? angebot.bis : 0]
      .filter(function (t) { return t > jetzt && isFinite(t); });
    if ((naviModus || angebot) && bis.length) {
      modusTimer = setTimeout(naviModusPruefen, Math.min.apply(null, bis) - jetzt + 60);
    }
    routeKlasse();
  }

  // "Stau umfahren" gibt es nur mit Strecke - ohne Ziel bliebe der Knopf tot
  function routeKlasse() {
    document.body.classList.toggle('route', !!(ziel && routePunkte.length));
  }
  // Die Bedienflaechen folgen der Karte: tags hell, mit Nachtansicht dunkel
  // Nachtansicht 'auto' | 'an' | 'aus' (v61, Florian 27.12.2026: „jetzt ist
  // eigentlich Nacht, aber er nimmt trotzdem die Tagansicht“). Auto richtet
  // sich nach der Sonne am Standort, nicht nach der Uhr: im Dezember ist es um
  // halb fünf dunkel, im Juni erst nach halb zehn.
  var nachtWahl = 'auto';
  function sonnenhoehe(lat, lon, t) {
    var g2 = Math.PI / 180, d = t / 86400000 - 10957.5;     // Tage seit 1.1.2000, 12 Uhr
    var g = (357.529 + 0.98560028 * d) * g2;
    var l = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * g2;
    var e = 23.439 * g2;
    var ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l));
    var dek = Math.asin(Math.sin(e) * Math.sin(l));
    var h = ((18.697374558 + 24.06570982441908 * d) * 15 + lon) * g2 - ra;
    return Math.asin(Math.sin(lat * g2) * Math.sin(dek) +
                     Math.cos(lat * g2) * Math.cos(dek) * Math.cos(h)) / g2;
  }
  function nachtSoll() {
    if (nachtWahl !== 'auto') return nachtWahl === 'an';
    var o = standort || [48.8, 9.2];                        // ohne GPS: Süddeutschland
    return sonnenhoehe(o[0], o[1], Date.now()) < -2;        // gut 15 Minuten nach Sonnenuntergang
  }
  function nachtPruefen() {
    var soll = nachtSoll();
    if (soll === nacht) return;
    nacht = soll;
    themaSetzen();
    stilSetzen();
  }
  function nachtKnopf() {
    $('s-nacht').textContent = nachtWahl === 'auto' ? 'automatisch' : nachtWahl;
    schalter('s-nacht', nachtWahl !== 'aus');
  }

  function themaSetzen() {
    document.body.classList.toggle('nacht', nacht);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.content = nacht ? '#171c23' : '#ffffff';
  }

  function tempoZoom() {
    if (tempoKmh >= 95) return 15;
    if (tempoKmh >= 55) return 16;
    return 17;
  }

  function folgeAnsicht(ll) {
    // Liegt ein Finger auf der Karte (Zoomen mit zwei Fingern), nicht
    // dagegen anfahren - sonst ruckelt die Geste. Danach geht es weiter.
    if (fingerAufKarte) return;
    if (!fahrmodus || kurs === null) {
      kamera({ center: m(ll), zoom: Math.max(karte.getZoom(), 16), duration: 800 });
      return;
    }
    var z = tempoZoom();
    // Die Stufe gilt, bis die Karte dort angekommen ist: Kommt mitten in der
    // Fahrt der Kamera die naechste Ortung, bliebe sie sonst weit draussen
    // haengen (nach „Andere Route“ oder Uebersicht).
    if (z !== zoomStufe) { zoomStufe = z; zoomFest = Date.now() + 1500; }
    else if (Date.now() > zoomFest) z = karte.getZoom();
    kamera({
      center: m(ll), zoom: z, bearing: kurs, pitch: 58,
      // Innenabstand oben schiebt den Fokuspunkt nach unten - das Auto sitzt
      // im unteren Drittel des SICHTBAREN Kartenausschnitts (die Bedienleiste
      // unten verdeckt ~40 %; mehr als 0.12 schoebe den Punkt darunter).
      padding: { top: Math.round(karte.getContainer().clientHeight * 0.12) },
      duration: 950, easing: function (t) { return t; }
    });
  }

  /* ------------------------------------------------------------------- Karte */
  function kartenAufbau() {
    karte = new maplibregl.Map({
      container: 'karte',
      style: STILE[nacht ? 'nacht' : 'tag'].url,
      center: [9.0576, 48.5216], zoom: 13,
      attributionControl: { compact: true, customAttribution: QUELLE },
      pitchWithRotate: false, dragRotate: false,
      // Erst ab 8 Pixeln Bewegung gilt eine Beruehrung als Verschieben (statt
      // 3). Im fahrenden Auto wackelt der Finger beim Antippen - und jedes
      // Verschieben schaltet das Folgen ab.
      clickTolerance: 8
    });
    karte.once('style.load', ebenenAnlegen);

    // Langer Druck setzt das Ziel - auf dem Handy gibt es kein Rechtsklick.
    // iOS/Safari feuert fuer dieselbe Beruehrung BEIDE Ereignisse: touchstart
    // und kurz darauf mousedown. Ohne Sperre liefen dadurch zwei Zeitgeber -
    // einer setzte still ein Ziel, der andere oeffnete das Menue. Genau so
    // ging im Betrieb das eingegebene Ziel verloren.
    var druckTimer = null, druckSperre = 0;
    function druckStart(e) {
      var jetzt = Date.now();
      if (jetzt - druckSperre < 800) return;      // dasselbe Antippen
      druckSperre = jetzt;
      clearTimeout(druckTimer);
      var p = [e.lngLat.lat, e.lngLat.lng];
      var pixel = e.point || { x: karte.getContainer().clientWidth / 2,
                               y: karte.getContainer().clientHeight / 2 };
      druckTimer = setTimeout(function () {
        druckTimer = null;
        // Immer fragen - nie stillschweigend etwas ueberschreiben.
        kartenMenue(p, pixel);
      }, 700);
    }
    function druckEnde() { clearTimeout(druckTimer); druckTimer = null; }
    karte.on('mousedown', druckStart);
    karte.on('touchstart', druckStart);
    ['mouseup', 'touchend', 'mousemove', 'touchmove', 'zoomstart', 'dragstart'].forEach(function (t) {
      karte.on(t, druckEnde);
    });

    karte.on('click', function (e) {
      if (stoppmodus) {
        stoppmodus = false; knopfStand();
        stoppHinzufuegen(e.lngLat.lat, e.lngLat.lng);
      } else if (staumodus) {
        staumodus = false; knopfStand();
        sperreHinzufuegen({
          ort: [e.lngLat.lat, e.lngLat.lng], radius: 220, minuten: 10,
          text: 'Stau von Hand', quelle: 'hand'
        });
        if (ziel) route(); else info('Stauzone gesetzt – jetzt das Ziel eingeben');
      }
    });

    // Klick auf eine Sperrzone loescht sie
    karte.on('click', 'sperr-flaeche', function (e) {
      if (stoppmodus || staumodus) return;
      var i = e.features && e.features[0] && e.features[0].properties.idx;
      if (i != null && sperren[i]) sperreEntfernen(sperren[i]);
    });

    // Folgen aus, wenn man die Karte mit EINEM Finger verschiebt. Zoomen mit
    // zwei Fingern laesst es an - MapLibre meldet dabei ebenfalls dragstart,
    // und genau das schaltete das Folgen bisher still ab.
    karte.on('dragstart', function (e) {
      kartenBeruehrt = Date.now();
      var t = e.originalEvent && e.originalEvent.touches;
      if (t && t.length > 1) return;
      if (folgen) folgenSetzen(false);
    });
    karte.on('zoomstart', function (e) { if (e.originalEvent) kartenBeruehrt = Date.now(); });
    // Mit der Maus (oder langem Ziehen) zaehlt das ENDE der Geste
    karte.on('dragend', function () { kartenBeruehrt = Date.now(); });
    var flaeche = karte.getCanvasContainer();
    flaeche.addEventListener('touchstart', function () {
      fingerAufKarte = true; kartenBeruehrt = Date.now();
    }, { passive: true });
    ['touchend', 'touchcancel'].forEach(function (t) {
      flaeche.addEventListener(t, function (e) {
        if (!e.touches || !e.touches.length) fingerAufKarte = false;
        kartenBeruehrt = Date.now();
      }, { passive: true });
    });
  }

  // Nach jedem Stilwechsel muessen die eigenen Ebenen neu angelegt werden -
  // setStyle wirft alles Fremde weg. Die Marker (DOM-Elemente) ueberleben.
  function ebenenAnlegen() {
    if (karte.getSource('routen')) return;

    // Live-Verkehr (gruen/gelb/rot) direkt auf der Karte - TomTom-Kacheln,
    // eigenes Freikontingent (200.000/Monat), unabhaengig von den Messpunkten
    // fuers Routing. Nur mit Schluessel.
    if (tomtomKey && verkehrKarteAn) {
      karte.addSource('tt-verkehr', {
        type: 'raster', tileSize: 256, minzoom: 8, maxzoom: 16,
        tiles: ['https://api.tomtom.com/traffic/map/4/tile/flow/relative0/{z}/{x}/{y}.png?key=' +
                encodeURIComponent(tomtomKey)],
        attribution: '© TomTom'
      });
      karte.addLayer({ id: 'tt-verkehr', source: 'tt-verkehr', type: 'raster',
                       paint: { 'raster-opacity': 0.8 } });
    }

    radwegeEbenen();

    karte.addSource('routen', { type: 'geojson', data: leer() });
    karte.addSource('sperrzonen', { type: 'geojson', data: leer() });

    karte.addLayer({ id: 'route-neben', source: 'routen', type: 'line',
      filter: ['==', ['get', 'art'], 'neben'],
      paint: { 'line-color': '#8a929c', 'line-width': 4, 'line-opacity': .55, 'line-dasharray': [1.6, 1.8] },
      layout: { 'line-cap': 'round', 'line-join': 'round' } });
    karte.addLayer({ id: 'route-wahl', source: 'routen', type: 'line',
      filter: ['==', ['get', 'art'], 'wahl'],
      paint: { 'line-color': ['get', 'farbe'], 'line-width': 7 },
      layout: { 'line-cap': 'round', 'line-join': 'round' } });
    karte.addLayer({ id: 'route-rand', source: 'routen', type: 'line',
      filter: ['==', ['get', 'art'], 'haupt'],
      paint: { 'line-color': nacht ? '#000' : '#fff', 'line-width': 11, 'line-opacity': .6 },
      layout: { 'line-cap': 'round', 'line-join': 'round' } });
    karte.addLayer({ id: 'route-haupt', source: 'routen', type: 'line',
      filter: ['==', ['get', 'art'], 'haupt'],
      paint: { 'line-color': '#1f6feb', 'line-width': 7 },
      layout: { 'line-cap': 'round', 'line-join': 'round' } });

    karte.addLayer({ id: 'sperr-flaeche', source: 'sperrzonen', type: 'fill',
      paint: { 'fill-color': '#c82d2d', 'fill-opacity': .2 } });
    karte.addLayer({ id: 'sperr-rand', source: 'sperrzonen', type: 'line',
      paint: { 'line-color': '#c82d2d', 'line-width': 2, 'line-opacity': .85 } });

    routenZeichnen();
    sperrenZeichnen();
  }
  function leer() { return { type: 'FeatureCollection', features: [] }; }

  /* ------------------------------------------------------------ Radwegenetz
   * Im Radmodus faerbt die Karte ein, was fuer das Rad zaehlt:
   *   gruen  = ausgewiesener Radweg oder Weg mit Radfreigabe
   *   ocker  = befestigter Feld-/Wirtschaftsweg (fahrbar, aber kein Radweg)
   *   rot    = fuer Rad gesperrt (bicycle=no)
   * Das Rot ist der eigentliche Zweck: es beantwortet auf einen Blick die
   * Frage "warum nimmt er den Weg da nicht?" - naemlich weil er nicht darf.
   * Beide Kartenstile liefern die Daten schon mit, es kostet keine Anfrage.
   * Nur die Feldnamen unterscheiden sich (OpenMapTiles vs. Shortbread).
   */
  var RAD_EBENEN = ['rad-feldweg', 'rad-weg', 'rad-gesperrt'];
  var BEFESTIGT = ['paved', 'asphalt', 'concrete', 'compacted',
                   'fine_gravel', 'paving_stones', 'cobblestone', 'sett'];
  var RAD_FREI = ['yes', 'designated', 'permissive', 'official'];

  function radwegeEbenen() {
    if (karte.getLayer('rad-weg')) return;
    var s = radFelder();
    if (!karte.getSource(s.quelle)) return;   // Stil ohne bekannte Strassendaten

    function ebene(id, filter, farbe, breite, strich) {
      var paint = { 'line-color': farbe, 'line-width': breite, 'line-opacity': .85 };
      if (strich) paint['line-dasharray'] = strich;
      karte.addLayer({
        id: id, source: s.quelle, 'source-layer': s.ebene, type: 'line',
        minzoom: 12, filter: filter,
        layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
        paint: paint
      });
    }

    ebene('rad-feldweg', ['all', s.istFeldweg, s.befestigt], '#b8801f', 3, [2.5, 1.5]);
    ebene('rad-weg', s.istRadweg, '#12a150', 3.5, null);
    ebene('rad-gesperrt', ['==', ['get', s.rad], 'no'], '#d63a3a', 3, [1.4, 1.4]);

    radwegeAnzeigen();
  }

  // Feldnamen der beiden Stile. Tag: OpenFreeMap/OpenMapTiles ("transportation",
  // class/subclass). Nacht: VersaTiles/Shortbread ("streets", kind).
  function radFelder() {
    if (nacht) {
      return {
        quelle: 'versatiles-shortbread', ebene: 'streets', rad: 'bicycle',
        istRadweg: ['any',
          ['==', ['get', 'kind'], 'cycleway'],
          ['all', ['match', ['get', 'kind'], ['path', 'footway', 'track'], true, false],
                  ['match', ['get', 'bicycle'], RAD_FREI, true, false]]],
        istFeldweg: ['==', ['get', 'kind'], 'track'],
        befestigt: ['any', ['match', ['get', 'surface'], BEFESTIGT, true, false],
                           ['match', ['get', 'tracktype'], ['grade1', 'grade2'], true, false]]
      };
    }
    return {
      quelle: 'openmaptiles', ebene: 'transportation', rad: 'bicycle',
      istRadweg: ['any',
        ['==', ['get', 'subclass'], 'cycleway'],
        ['all', ['match', ['get', 'class'], ['path', 'track'], true, false],
                ['match', ['get', 'bicycle'], RAD_FREI, true, false]]],
      istFeldweg: ['==', ['get', 'class'], 'track'],
      befestigt: ['match', ['get', 'surface'], BEFESTIGT, true, false]
    };
  }

  function radwegeAnzeigen() {
    var sicht = modus === 'rad' ? 'visible' : 'none';
    RAD_EBENEN.forEach(function (id) {
      if (karte && karte.getLayer(id)) karte.setLayoutProperty(id, 'visibility', sicht);
    });
  }

  // Kleines Menue am Druckpunkt: was soll dieser Ort werden? Ohne das hat
  // ein versehentlicher langer Druck das ganze Ziel ueberschrieben.
  function kartenMenue(ort, pixel) {
    menueSchliessen();
    var m = document.createElement('div');
    m.id = 'kartenmenue';
    var hoehe = 4 * 46 + 8;
    m.style.left = Math.min(Math.max(pixel.x - 80, 8),
                            karte.getContainer().clientWidth - 168) + 'px';
    // Deutlich ueber dem Finger: sonst landet der Klick beim Loslassen auf
    // einem Menuepunkt und loest ihn sofort aus.
    m.style.top = Math.max(pixel.y - hoehe - 40, 8) + 'px';

    // Reihenfolge bewusst: das Harmlose oben, das Ersetzen ganz unten.
    var eintraege = [];
    if (ziel) {
      eintraege.push(['Zwischenziel', function () { stoppHinzufuegen(ort[0], ort[1]); }]);
      eintraege.push(['Stau hier', function () {
        sperreHinzufuegen({ ort: ort, radius: 220, minuten: 10,
                            text: 'Stau von Hand', quelle: 'hand' });
        route();
      }]);
      eintraege.push(['Ziel ersetzen', function () { zielSetzen(ort[0], ort[1], 'Kartenpunkt'); }]);
    } else {
      eintraege.push(['Als Ziel', function () { zielSetzen(ort[0], ort[1], 'Kartenpunkt'); }]);
      eintraege.push(['Zwischenziel', function () { stoppHinzufuegen(ort[0], ort[1]); }]);
      eintraege.push(['Stau hier', function () {
        sperreHinzufuegen({ ort: ort, radius: 220, minuten: 10,
                            text: 'Stau von Hand', quelle: 'hand' });
      }]);
    }
    eintraege.push(['Abbrechen', null]);

    // Erst nach kurzer Schutzzeit bedienbar - der Klick beim Loslassen der
    // langen Beruehrung darf nichts ausloesen.
    var frei = Date.now() + 400;
    eintraege.forEach(function (eintrag) {
      var b = document.createElement('button');
      b.textContent = eintrag[0];
      if (!eintrag[1]) b.className = 'ab';
      if (eintrag[0] === 'Ziel ersetzen') b.className = 'ernst';
      b.onclick = function (e) {
        e.stopPropagation();
        if (Date.now() < frei) return;
        menueSchliessen();
        if (eintrag[1]) eintrag[1]();
      };
      m.appendChild(b);
    });
    document.body.appendChild(m);
    setTimeout(function () {
      document.addEventListener('click', menueSchliessen, { once: true });
    }, 450);
  }

  function menueSchliessen() {
    var offen = $('kartenmenue');
    if (offen) offen.remove();
  }

  function stilSetzen() {
    var st = STILE[nacht ? 'nacht' : 'tag'];
    document.body.style.background = st.hg;
    $('karte').style.background = st.hg;
    // diff:false = Stil immer ganz neu aufbauen. Mit dem Abgleich (Standard)
    // wirft MapLibre unsere Ebenen weg, meldet aber kein 'style.load' - dann
    // fehlten Route und Verkehrslinien nach dem Zurueckschalten auf Tag.
    karte.setStyle(st.url, { diff: false });
    karte.once('style.load', ebenenAnlegen);
    // Sicherheitsnetz: steht die Karte still und die Ebenen fehlen doch, nachholen
    karte.once('idle', function () { if (!karte.getSource('routen')) ebenenAnlegen(); });
  }

  // „Andere Route“: jeder Weg in der Farbe seiner Kachel. Gruen, Gelb und Rot
  // gehoeren der Verkehrslage, Blau der laufenden Route.
  var WAHL_FARBEN = ['', '#b07cf7', '#f47fc0'];
  function routenZeichnen() {
    setTimeout(naviModusPruefen, 0);
    if (!karte.getSource('routen')) return;
    var fs = [];
    function linie(v, haupt, farbe) {
      fs.push({ type: 'Feature',
        properties: { art: haupt ? 'haupt' : farbe ? 'wahl' : 'neben', farbe: farbe || '' },
        geometry: { type: 'LineString', coordinates: v.koord.map(m) } });
    }
    varianten.forEach(function (v, j) { if (!angebot || j === variante) linie(v, j === variante); });
    if (angebot) angebot.liste.forEach(function (v, i) { if (!v.jetzt) linie(v, false, WAHL_FARBEN[i]); });
    karte.getSource('routen').setData({ type: 'FeatureCollection', features: fs });
    karte.setPaintProperty('route-rand', 'line-color', nacht ? '#000' : '#fff');
  }

  function sperrenZeichnen() {
    lageNr++;                             // gemerkte Fahrzeiten samt Stau gelten nicht mehr
    stauKnopf();
    if (!karte.getSource('sperrzonen')) return;
    karte.getSource('sperrzonen').setData({
      type: 'FeatureCollection',
      features: sperren.map(function (sp, i) {
        return { type: 'Feature', properties: { idx: i },
                 geometry: { type: 'Polygon', coordinates: [kreisPolygon(sp.ort, sp.radius)] } };
      })
    });
  }

  /* ---------------------------------------------------------------- Standort */
  // Startet die Positionsabfrage - oder startet sie neu, wenn sie haengt
  // (siehe gpsWache). Die alte wird vorher abgemeldet, sonst kaeme jede
  // Position doppelt.
  function standortStarten() {
    if (!navigator.geolocation) { info('Kein Standort verfügbar'); return; }
    if (gpsId !== null) { try { navigator.geolocation.clearWatch(gpsId); } catch (e) {} }
    gpsNeustart = Date.now();
    gpsId = navigator.geolocation.watchPosition(positionNeu, positionFehler,
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }

  // Ein Fehler in einem Teil (Banner, Blitzer, ...) darf die anderen nicht
  // mitreissen - schon gar nicht das Folgen der Karte.
  function sicher(f, ll) {
    try { f(ll); } catch (e) { if (window.console) console.error(e); }
  }

  // GPS-Filter gegen Spruenge "mitten in die Pampa": iOS schiebt zwischen
  // gute GPS-Positionen immer wieder grobe Schaetzungen aus Funkzellen/WLAN
  // (±100 m bis Kilometer) und liefert nach Tunneln alte, zwischengespeicherte
  // Positionen. Die werden verworfen, solange vor kurzem eine gute kam. Ohne
  // gute Position nimmt die Seite nach GPS_GROB_HALTEN auch grobe - besser
  // als stehenzubleiben.
  var GPS_GROB_HALTEN = 15000;
  var gpsGut = null;                     // zuletzt angenommene: {ll, t, acc, da}
  var gpsSprungZahl = 0, gpsGrobSeit = 0, gpsVerworfenAcc = 0;
  var standortGezeigt = null;            // auf die Route eingerastet

  function positionTaugt(ll, acc, t) {
    var jetzt = Date.now();
    if (jetzt - t > 15000) return false;                     // alt
    if (!gpsGut) return true;
    if (t <= gpsGut.t) return false;                         // doppelt
    if (jetzt - gpsGut.da > GPS_GROB_HALTEN) return true;   // lange nichts Gutes
    if (acc > Math.max(50, 3 * gpsGut.acc)) return false;    // grobe Schaetzung
    // Mehr als 250 km/h (Genauigkeit abgezogen): Sprung. Dreimal hintereinander
    // dasselbe "Springen" ist dagegen echt - dann lag eher die alte falsch.
    var dt = (t - gpsGut.t) / 1000;
    if (abstand(gpsGut.ll, ll) - acc - gpsGut.acc > dt * 70 && gpsSprungZahl < 3) {
      gpsSprungZahl++;
      return false;
    }
    return true;
  }

  // Punkt auf der Route zur Lotposition (fuer die Anzeige)
  function punktAufStrecke(lp) {
    var a = routePunkte[lp.idx - 1], b = routePunkte[lp.idx];
    var seg = kumWeg[lp.idx] - kumWeg[lp.idx - 1];
    var t = seg > 0 ? Math.max(0, Math.min(1, (lp.s - kumWeg[lp.idx - 1]) / seg)) : 0;
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  }

  function positionNeu(p) {
    if (ruhe) return;                     // Fahrt beendet, nichts mehr verfolgen
    letzteMeldung = Date.now();
    var ll = [p.coords.latitude, p.coords.longitude];
    var acc = p.coords.accuracy || 0;
    var t = p.timestamp || Date.now();
    if (!positionTaugt(ll, acc, t)) { gpsVerworfenAcc = acc; return; }
    gpsSprungZahl = 0;
    gpsVerworfenAcc = 0;
    var vorher = gpsGut;
    gpsGut = { ll: ll, t: t, acc: acc, da: Date.now() };
    gpsGrobSeit = acc > 300 ? (gpsGrobSeit || Date.now()) : 0;
    var erste = !standort;
    standort = ll;
    genauigkeit = acc;
    // Tempo und Richtung: iOS meldet -1 (bei uns null), solange es sie nicht
    // kennt - in der App "Werkstatt" auch mal laenger. Dann aus der Bewegung
    // seit der letzten guten Position.
    var v = p.coords.speed, h = p.coords.heading, eigen = false;
    if (typeof v !== 'number' || isNaN(v) || v < 0) {
      v = null;
      var dt = vorher ? (t - vorher.t) / 1000 : 0;
      if (vorher && dt >= 0.5 && dt <= 10 && acc <= 30 && vorher.acc <= 30) {
        var weg = abstand(vorher.ll, ll);
        v = weg / dt;
        eigen = true;
        if (v > 2.5 && weg > 8) h = window.Verkehr.peilung(vorher.ll, ll);
      }
    }
    // Kurs erst ab 2,5 m/s: beim Rangieren und Rueckwaerts-Ausparken meldet
    // das iPhone die Bewegungsrichtung - rueckwaerts. Die Karte stand dann
    // "falsch herum" und blieb so bis zum Losfahren. Langsam auf der Route
    // gilt deshalb die Richtung der Strecke.
    var lp = (fahrmodus && routePunkte.length > 1) ? lotAufStrecke(ll) : null;
    if (lp && lp.d < 25 && (v || 0) < 4) {
      kurs = window.Verkehr.peilung(routePunkte[lp.idx - 1], routePunkte[lp.idx]);
    } else if (typeof h === 'number' && !isNaN(h) && h >= 0 && (v || 0) > 2.5) {
      kurs = h;
    }
    if (v === null) tempoKmh = 0;
    else if (eigen) tempoKmh = tempoKmh * 0.5 + v * 3.6 * 0.5;   // aus Positionen: glaetten
    else tempoKmh = v * 3.6;
    // Auf der Route rastet der Punkt auf der Linie ein, statt neben ihr zu
    // zittern (gerechnet wird weiter mit der echten Position)
    var zeigen = (lp && lp.d <= Math.max(20, Math.min(acc, 50))) ? punktAufStrecke(lp) : ll;
    standortGezeigt = zeigen;
    gpsAnzeigen(0);
    sicher(function () { ichZeichnen(zeigen, acc); });
    if (folgen) {
      sicher(function () {
        if (erste) karte.jumpTo({ center: m(zeigen), zoom: 16 });
        else folgeAnsicht(zeigen);
      });
    }
    if (angekommen) { sicher(nachAnkunft, ll); sicher(standPruefen); return; }
    if (erste && ziel) route();
    if (ziel && !gesagt.ziel && Date.now() - fahrtGemerkt > 60000) fahrtMerken();
    stopps.forEach(function (s) { if (!s.da && abstand(ll, s.ort) < 80) s.da = true; });
    if (ziel && routePunkte.length) {
      sicher(bannerAktualisieren, ll);
      sicher(endeKnopf);
      if (angekommen) return;             // eben angekommen: ab jetzt Ruhe
      [abweichungPruefen, fahrdatenZeigen,
       durchfahrenPruefen, alternativenRaeumen, uhrStandSenden].forEach(function (f) { sicher(f, ll); });
      if (blitzBisS && lotS > blitzBisS - 5000) sicher(blitzerNachladen);
      if (naviNeu) { naviNeu = false; letzteNeu = Date.now(); abseitsZaehler = 0; route(); }
      else sicher(naviGesagtMelden);
    }
    // Blitzer hängen NICHT am Ziel: bis 08.10.2026 lief der Warner nur,
    // solange eine Route berechnet war - auf der bekannten Strecke ohne
    // eingegebenes Ziel schwieg er also komplett. Genau das war gemeldet.
    sicher(blitzerPflegen, ll);
    sicher(blitzPruefen, ll);
    sicher(hindernisPruefen, ll);         // Liste gibt es nur mit Route (verkehrPruefen)
    // Ohne Route gingen die eben gewarnten Blitzer bisher nicht an die App -
    // nach dem Sperren des Bildschirms warnte sie dann denselben noch einmal
    if (!(ziel && routePunkte.length)) sicher(naviGesagtMelden);
    sicher(tempoEcke, ll);
    // Auch hier nachsehen, ob eine neuere Fassung liegt: ob die App
    // "Werkstatt" beim Oeffnen der Kachel visibilitychange feuert, ist nicht
    // verlaesslich - ein GPS-Fix kommt dagegen sicher. standPruefen() bremst
    // sich selbst auf alle fuenf Minuten.
    sicher(standPruefen);
  }

  function positionFehler(e) {
    if (e.code === 1) { info('Standort abgelehnt – in den Einstellungen erlauben'); return; }
    info('GPS-Signal fehlt – suche weiter …');
    // Kein Signal oder Zeitueberschreitung: neu anstossen, aber nicht im
    // Sekundentakt
    if (Date.now() - gpsNeustart > 15000) standortStarten();
  }

  // Laeuft alle 2 Sekunden. Erkennt die eingeschlafene Positionsabfrage und
  // laesst Folgen beim Fahren wieder einrasten.
  function gpsWache() {
    if (ruhe) { $('gpsfahne').hidden = true; return; }
    var jetzt = Date.now();
    var still = letzteMeldung ? jetzt - letzteMeldung : 0;
    var alt = still > GPS_STILL;
    gpsAnzeigen(alt ? still : 0);
    if (alt && jetzt - gpsNeustart > 15000) standortStarten();
    if (!folgen && !angebot && standort && !alt && tempoKmh >= 15 &&
        jetzt - kartenBeruehrt > WIEDER_FOLGEN && $('sheet').hidden && !$('kartenmenue')) {
      folgenSetzen(true);
    }
  }

  function gpsAnzeigen(still) {
    var f = $('gpsfahne'), alt = still > 0, jetzt = Date.now();
    // Es kommen Positionen, aber nur verworfene (grob oder Spruenge)
    var gehalten = !alt && gpsGut && gpsVerworfenAcc && jetzt - gpsGut.da > 5000;
    // Dauerhaft grob: meist ist "Genauer Standort" fuer die App aus
    var grob = !alt && gpsGrobSeit && jetzt - gpsGrobSeit > 20000;
    f.hidden = !(alt || gehalten || grob);
    if (alt) f.textContent = '⚠︎ Kein GPS seit ' + Math.round(still / 1000) +
                             ' s – Standort wird neu gesucht';
    else if (gehalten) f.textContent = '⚠︎ GPS ungenau (±' + Math.round(gpsVerworfenAcc) +
                                       ' m) – Position gehalten';
    else if (grob) f.textContent = '⚠︎ GPS sehr ungenau (±' + Math.round(genauigkeit) +
                                   ' m) – iPhone-Einstellungen › Datenschutz › Ortungsdienste › diese App › „Genauer Standort“ an?';
    if (ichMarke) ichMarke.getElement().classList.toggle('alt', alt || gehalten);
    naviModusPruefen();
  }

  var kegelMarke = null;
  function ichZeichnen(ll, genauigkeit) {
    if (!ichMarke) {
      var kegelEl = document.createElement('div');
      kegelEl.className = 'ich-kegel';
      // rotationAlignment 'map': der Kegel zeigt die echte Himmelsrichtung
      // und dreht mit der Karte mit - MapLibre uebernimmt das Rechnen.
      kegelMarke = new maplibregl.Marker({
        element: kegelEl, rotationAlignment: 'map', pitchAlignment: 'map', anchor: 'bottom'
      }).setLngLat(m(ll)).addTo(karte);
      var punktEl = document.createElement('div');
      punktEl.className = 'ich-punkt';
      ichMarke = new maplibregl.Marker({ element: punktEl, rotationAlignment: 'viewport' })
        .setLngLat(m(ll)).addTo(karte);
    } else {
      ichMarke.setLngLat(m(ll));
      kegelMarke.setLngLat(m(ll));
    }
    kegelMarke.getElement().style.display = kurs === null ? 'none' : 'block';
    if (kurs !== null) kegelMarke.setRotation(kurs);
  }

  /* ------------------------------------------------------------ Zwischenziele */  /* ------------------------------------------------------------ Zwischenziele */
  function stoppHinzufuegen(lat, lon, name) {
    stopps.push({ ort: [lat, lon], name: name || ('Stopp ' + (stopps.length + 1)) });
    fahrtMerken();
    stoppMarkenZeichnen();
    stoppListeZeichnen();
    if (ziel) route(); else info('Zwischenziel gesetzt – jetzt noch das Ziel eingeben');
  }
  function stoppEntfernen(i) {
    stopps.splice(i, 1);
    fahrtMerken();
    stoppMarkenZeichnen(); stoppListeZeichnen();
    if (ziel) route();
  }
  function stoppMarkenZeichnen() {
    stoppMarken.forEach(function (mk) { mk.remove(); });
    stoppMarken = stopps.map(function (sp, i) {
      var el = document.createElement('div');
      el.className = 'stopp-punkt';
      el.textContent = i + 1;
      el.onclick = function (e) { e.stopPropagation(); stoppEntfernen(i); };
      return new maplibregl.Marker({ element: el, rotationAlignment: 'viewport' })
        .setLngLat(m(sp.ort)).addTo(karte);
    });
  }

  function stoppListeZeichnen() {
    var l = $('stoppliste');
    // Auch leeren, nicht nur verstecken - sonst bleiben tote Knoepfe im
    // Dokument stehen und lassen sich weiter antippen.
    if (!stopps.length) { l.hidden = true; l.innerHTML = ''; return; }
    l.hidden = false;
    l.innerHTML = '';
    stopps.forEach(function (s, i) {
      var b = document.createElement('button');
      b.innerHTML = '<b>' + (i + 1) + '</b> ' + s.name + ' <span>✕</span>';
      b.onclick = function () { stoppEntfernen(i); };
      l.appendChild(b);
    });
  }

  /* ---------------------------------------------------------------- Sperrzonen */
  // Zeitverlust der Stoerungen, durch die die gewaehlte Route trotz allem
  // hindurchfuehrt (weil es nichts Besseres gibt oder die Schwelle nicht
  // erreicht ist). Der Betrag wird auf die Ankunftszeit aufgeschlagen -
  // BRouter selbst rechnet immer mit freier Fahrt.
  // `ab`: erst ab diesem Routenpunkt zaehlen (was hinter einem liegt, ist
  // schon durchfahren).
  function stauAufRoute(ab) {
    return Math.round(stauVorMir(ab));
  }
  function stauVorMir(ab) {
    if (!routePunkte.length) return 0;
    var v = varianten[variante];
    if (v && v.koord === routePunkte) return stauVon(v, ab);
    return stauAuf(ab ? routePunkte.slice(ab) : routePunkte);
  }

  // Minuten Stau auf einer Strecke: je Sperre anteilig nach den Metern, die
  // die Strecke durch ihren Kreis faehrt - wer ihn ganz quert, bekommt die
  // vollen Minuten. BRouter rechnet das Gewicht anders an (siehe
  // MINUTE_KOSTEN) - die Wahl zwischen den Vorschlaegen trifft deshalb diese
  // Rechnung, nicht BRouters Kosten. `fuerWahl`: Hand- und Vollsperren
  // zaehlen dann so schwer, wie sie beim Routing wiegen (Vergleich der
  // Vorschlaege), sonst wie gemeldet (Anzeige der Ankunftszeit).
  // `ohneVorMir`: die Stellen des Stau-Knopfs nicht mitzaehlen.
  // `ohneKetten`: die gemessenen Staus auch nicht (siehe stauVon).
  function stauAuf(koord, fuerWahl, ohneVorMir, ohneKetten) {
    var summe = 0;
    if (!koord || koord.length < 2) return 0;
    sperren.forEach(function (sp) {
      if (ohneVorMir && istVorMir(sp)) return;
      if (ohneKetten && sp.weg) return;
      var min = fuerWahl ? wahlMinuten(sp) : sp.minuten;
      if (!min) return;
      var drin = streckeImKreis(koord, sp.ort, sp.radius);
      if (drin > 0) summe += min * Math.min(1, drin / (2 * sp.radius));
    });
    return summe;
  }
  function wahlMinuten(sp) {
    if (sp.hart) return Math.max(sp.minuten || 0, 60);
    if (sp.quelle === 'hand') return Math.max(sp.minuten || 0, HAND_MINUTEN);
    return sp.minuten || 0;
  }
  // Fahrzeit einer Variante MIT dem Stau, durch den sie fuehrt. BRouters
  // eigene Zeit (`min`) rechnet immer mit freier Fahrt - nach ihr sortiert,
  // saehe die Route mitten durch den Stau immer am schnellsten aus.
  function zeit(v) {
    if (v.malusNr !== lageNr) { v.malus = stauVon(v, 0, true); v.malusNr = lageNr; }
    return v.min + v.malus;
  }

  // Seit v63 wird der Verkehr auf JEDEM Vorschlag gemessen, bevor gewaehlt
  // wird (Verkehr.messen: Tempo jetzt gegen freie Fahrt auf allen Strassen).
  // Damit zaehlt der wirkliche Verlust auf dem ganzen Weg, nicht nur der in
  // den gemerkten Sperrkreisen - auch der auf der Umfahrung selbst.
  var MESS_HALTEN = 15 * 60 * 1000;
  function gemessen(v) { return !!(v && v.mess && Date.now() - v.messUm < MESS_HALTEN); }
  function kumVon(v) {
    if (!v.kum || v.kum.length !== v.koord.length) {
      v.kum = [0];
      for (var i = 1; i < v.koord.length; i++) v.kum[i] = v.kum[i - 1] + abstand(v.koord[i - 1], v.koord[i]);
    }
    return v.kum;
  }
  // Minuten Stau auf einem Vorschlag, ab Punkt `ab`. Ungemessen (kein
  // Schluessel, Funkloch, Rad) zaehlen wie bisher nur die Sperrkreise.
  function stauVon(v, ab, fuerWahl, ohneVorMir) {
    if (!v || !v.koord) return 0;
    var mess = gemessen(v);
    var summe = stauAuf(ab ? v.koord.slice(ab) : v.koord, fuerWahl, ohneVorMir, mess);
    if (!mess) return summe;
    var hier = ab ? kumVon(v)[ab] : 0;
    v.mess.laeufe.forEach(function (l) {
      if (l.bis <= hier) return;
      // Steht dort schon eine Meldung (Autobahn, Land, von Hand), zaehlt der
      // Stau nur einmal
      if (sperren.some(function (sp) {
        if (sp.weg || (ohneVorMir && istVorMir(sp))) return false;
        if (!(fuerWahl ? wahlMinuten(sp) : sp.minuten)) return false;
        return l.orte.some(function (o) { return abstand(o, sp.ort) <= sp.radius; });
      })) return;
      summe += l.minuten * (hier > l.von ? (l.bis - hier) / (l.bis - l.von) : 1);
    });
    return summe;
  }

  // Preis je Kilometer kleiner Strasse fuer DIESE Auswahl (siehe KLEIN_PREIS).
  // Massstab ist der Weg, den man bei freier Fahrt naehme: Wie viel verliert
  // man darauf gerade? Alle Vorschlaege bekommen denselben Preis.
  function kleinPreis(liste) {
    if (modus === 'rad' || schleichErzwingen) return 0;
    if (feldwegeFrei) return KLEIN_PREIS_STAU;
    var normal = normalWeg(liste), verlust = normal ? zeit(normal) - normal.min : 0;
    return KLEIN_PREIS - (KLEIN_PREIS - KLEIN_PREIS_STAU) * Math.min(1, verlust / KLEIN_STAU_VOLL);
  }
  // Der Weg, den man bei freier Fahrt naehme
  function normalWeg(liste) {
    return liste.reduce(function (a, v) {
      return !a || v.min + KLEIN_PREIS * kleinKm(v) < a.min + KLEIN_PREIS * kleinKm(a) ? v : a;
    }, null);
  }
  function kleinKm(v) { return ((v.art && v.art.wohn) || 0) / 1000; }
  // Dasselbe nur fuer den Rest ab Meter `s` - was hinter uns liegt, zaehlt nicht
  function kleinRest(v, s) {
    var m = v.messages, i = 1, weg = 0;
    if (!m || m.length < 2) {
      var kum = kumVon(v);
      return kleinKm(v) * (1 - s / (kum[kum.length - 1] || 1));
    }
    var iD = m[0].indexOf('Distance');
    for (; i < m.length; i++) {
      weg += parseInt(m[i][iD], 10) || 0;
      if (weg > s) break;
    }
    return streckenArt([m[0]].concat(m.slice(i))).wohn / 1000;
  }
  // Danach wird sortiert: Minuten samt Stau plus Zuschlag fuer kleine Strassen
  function wahlWert(v, preis) { return zeit(v) + preis * kleinKm(v); }

  // Ab wie viel Verlust sich die Suche nach einer Umfahrung lohnt. Bis v62
  // starr 5 Minuten - auf einer Fahrt von 20 Minuten blieb so jede rote
  // Stelle unbeachtet. „Automatisch“: ein Achtel der Fahrzeit, zwischen 2 und
  // 5 Minuten. Unter 2 Minuten liegt der Messfehler; ob die Umfahrung dann
  // wirklich genommen wird, entscheidet immer der Zeitvergleich.
  function grenzMinuten(fahrzeit) {
    if (schwelle) return schwelle;
    return Math.max(2, Math.min(5, (fahrzeit || 16) / 8));
  }

  // Aus dem gemeldeten Zeitverlust wird das Sperrgewicht (Kosten je Meter im
  // Kreis, siehe MINUTE_KOSTEN). Ein 20-Minuten-Stau verbiegt die Route
  // deutlich staerker als ein 6-Minuten-Stau. Ein gemessener Stau liegt als
  // Kette enger Kreise auf der Strasse; jeder traegt seinen Anteil. Dass
  // BRouter davon nur etwa ein Viertel anrechnet, gleicht ANRECHNUNG aus
  // (nachgemessen 30.12.2026 mit 20 Staus auf 13 Strecken).
  function gewichtAus(sp) {
    if (sp.hart) return 0;                          // 0 = harte Sperre
    var min = sp.weg ? Math.max(0.2, sp.gesamt / sp.stuecke)
                     : Math.max(wahlMinuten(sp), sp.gesamt || 0, 1);
    // Nie 0 - ohne Gewicht wuerde BRouter die Zone hart sperren
    return Math.max(1, Math.round(min * MINUTE_KOSTEN / (2 * sp.radius * ANRECHNUNG)));
  }

  function sperreHinzufuegen(s) {
    var sp = {
      ort: s.ort,
      radius: s.radius || 220,
      hart: !!s.hart,
      minuten: s.minuten || 0,
      gesamt: s.gesamtMinuten || s.minuten || 0,   // ganzer Stau (TomTom-Kette)
      text: s.text || 'Stau',
      quelle: s.quelle || 'hand',
      ref: s.ref || null,                 // Autobahn, fuers Nachmessen
      art: s.art || null,                 // 'sperrung': Nachtsperrung mit Zeitfenster
      // Gemessener Stau: Punkte zum Nachmessen, Zahl der Kreise, Kennung der Kette
      weg: s.weg || null, stuecke: s.stuecke || 1, kette: s.kette || null,
      bestaetigt: Date.now()              // zuletzt als Stau gemessen
    };
    sp.gewicht = gewichtAus(sp);
    sperren.push(sp);
    sperrenZeichnen();
    stoerfahne();
    return sp;
  }

  function sperreEntfernen(s) {
    if (sperren.indexOf(s) < 0) return;
    sperren = sperren.filter(function (sp) { return sp !== s && !(s.kette && sp.kette === s.kette); });
    sperrenZeichnen();
    stoerfahne();
    if (ziel) route();
  }
  // Eine Kette ist fuer den Fahrer EINE Stoerung: von jeder nur den ersten Kreis
  function stoerungen() {
    var ketten = {};
    return sperren.filter(function (sp) {
      if (!sp.kette) return true;
      if (ketten[sp.kette]) return false;
      return (ketten[sp.kette] = true);
    });
  }

  function sperrenLeeren(nurQuelle) {
    sperren = sperren.filter(function (sp) { return nurQuelle && sp.quelle !== nurQuelle; });
    sperrenZeichnen();
    stoerfahne();
  }

  // Sichtbar machen, wenn nur der Ersatzdienst laeuft - sonst wundert man
  // sich, warum die drei Vorschlaege fehlen und keine Umfahrung greift.
  function ersatzfahne(an, grund) {
    var f = $('ersatzfahne');
    f.hidden = !an;
    if (an) f.textContent = '⚠︎ Ersatzdienst' + (grund ? ' · ' + grund : '') +
                            ' · Umfahrung eingeschränkt';
  }

  function stoerfahne() {
    var f = $('stoerfahne'), n = stoerungen().length;
    if (!n) { f.hidden = true; return; }
    f.hidden = false;
    // „Umfahrung aktiv“ nur, wenn auch umfahren wird: Fuehrt die Route selbst
    // durch den Stau, weil es nichts Besseres gibt, steht das da.
    var gespart = gespartText(), drauf = gespart ? 0 : stauAufRoute();
    f.textContent = drauf >= 1
      ? 'Stau auf der Strecke · ' + drauf + ' min ›'
      : 'Umfahrung aktiv · ' + n + (n === 1 ? ' Störung' : ' Störungen') + gespart + ' ›';
  }

  // Wirklich gesparte Minuten: um wie viel spaeter man ankaeme, wenn man
  // einfach durch den Stau fuehre. Hier stand bis v44 die Summe der
  // gemeldeten Stauminuten - die zog den Umweg selbst nicht ab und behauptete
  // deshalb regelmaessig ein Mehrfaches (17 statt 6 Minuten). Beide Wege
  // werden mit den GEMELDETEN Minuten gerechnet (nicht mit `zeit()`, das
  // Hand- und Vollsperren fuer die Auswahl hochzieht) und bei jedem Aufruf
  // neu - fallen Stoerungen weg, schrumpft die Zahl mit.
  function gespartText() {
    var gew = varianten[variante];
    if (!vergleichsweg || !gew || !gew.koord) return '';
    var durch = vergleichsweg.min + stauVon(vergleichsweg);
    var umweg = gew.min + stauVon(gew);
    var min = Math.round(durch - umweg);
    return min >= 1 ? ' · ' + min + ' min gespart' : '';
  }

  // Fahne antippen: zur Stoerung springen und sie benennen. Bei mehreren
  // reihum durchgehen, damit man jede einzeln ansehen kann.
  var stoerZeiger = 0;
  function stoerungZeigen() {
    var liste = stoerungen();
    if (!liste.length) return;
    stoerZeiger = stoerZeiger % liste.length;
    var sp = liste[stoerZeiger];
    stoerZeiger++;
    folgenSetzen(false);
    karte.easeTo({ center: [sp.ort[1], sp.ort[0]], zoom: 15, bearing: 0, pitch: 0, duration: 700 });
    info(sp.text + (liste.length > 1
      ? ' · ' + stoerZeiger + '/' + liste.length + ' – nochmal tippen für die nächste'
      : ' · tippe den roten Kreis an, um sie zu löschen'));
  }

  // BRouter erwartet lon,lat,radius[,gewicht], mehrere durch | getrennt.
  // Ohne Gewicht ist die Zone hart gesperrt, mit Gewicht nur teuer.
  // `ohneStau`: nur Hand- und Vollsperren - fuer den Vergleichsweg, der
  // einfach durch den Stau faehrt.
  // `punkte` (Start, Zwischenziele, Ziel): Liegt einer davon IN einer harten
  // Sperre, lehnt BRouter die ganze Anfrage ab ("last wpt in restricted
  // area") - die App fiel dann auf den Ersatzdienst zurueck und umfuhr gar
  // nichts mehr. Eine Sperrung am Ziel kann man nicht umfahren, nur moeglichst
  // kurz durchqueren: solche Zonen gehen deshalb als sehr teuer statt als
  // gesperrt an den Rechner. Nur fuer die Anfrage - der Vergleich mit
  // `gerechneteNogos` laeuft weiter ohne `punkte`.
  var NOGO_AM_PUNKT = 500;               // Gewicht einer Sperre, in der ein Wegpunkt liegt
  function nogoParameter(ohneStau, punkte) {
    var liste = ohneStau
      ? sperren.filter(function (s) { return s.quelle === 'hand' || s.hart; })
      : sperren;
    if (!liste.length) return '';
    return '&nogos=' + liste.map(function (s) {
      var gewicht = s.gewicht;
      if (!gewicht && punkte && punkte.some(function (p) {
        return abstand(p, s.ort) <= s.radius + 50;
      })) gewicht = NOGO_AM_PUNKT;
      return s.ort[1].toFixed(6) + ',' + s.ort[0].toFixed(6) + ',' + s.radius +
             (gewicht ? ',' + gewicht : '');
    }).join('|');
  }

  // Rueckhalt zu `punkte`: BRouter legt Start und Ziel erst auf die naechste
  // Strasse und prueft DANN - eine Vollsperrung 390 m neben dem Ziel lehnte er
  // so noch ab (Stuttgart, 27.12.2026), und die App lief im Notlauf. Kommt
  // dieser Fehler, geht dieselbe Anfrage mit teuren statt harten Zonen raus.
  function nogosWeich(nogos) {
    return nogos.replace(/^&nogos=/, '').split('|').map(function (z) {
      return z.split(',').length === 3 ? z + ',' + NOGO_AM_PUNKT : z;
    }).join('|').replace(/^(?=.)/, '&nogos=');
  }

  /* ------------------------------------------------------- Sofort ausweichen */
  // Fuer den Moment, in dem man IM Stau steht, den keine Quelle meldet:
  // legt zwei enge Sperren auf die eigene Route direkt voraus und rechnet
  // neu - diesmal mit erzwungenem Schleichweg-Vorschlag, egal wie lang die
  // Fahrt ist. Kein Warten auf TomTom oder Meldungen.
  // Seit v61 ein Umschalter (Florian 27.12.2026: „kann ich das auch wieder
  // rueckgaengig machen, wenn ich versehentlich drauf geklickt habe?“): der
  // zweite Druck nimmt den Stau zurueck. Vorher blieben die beiden Sperren
  // liegen, bis man sie im Menue mitsamt allen Stopps loeschte.
  var AUSWEICH_MEHR = 12;              // Minuten, die eine Umfahrung mehr kosten darf
  var AUSWEICH_HALTEN = 20 * 60 * 1000, AUSWEICH_WEIT = 3000;
  var ausweich = null;                 // { min, wunsch, offen } - Lage beim Druecken
  var routeSatz = '';                  // Meldung, die nach dem Rechnen stehen soll
  function istVorMir(sp) { return sp.text === 'Stau vor mir'; }

  function stauKnopf() {
    var an = sperren.some(istVorMir), k = $('k-stau'), fragt = !$('stauwo').hidden;
    if (!an && ausweich) { variantenWunsch = ausweich.wunsch; ausweich = null; }
    k.classList.toggle('zurueck', an || fragt);
    k.innerHTML = fragt ? 'Abbrechen' : an ? 'Kein Stau' : 'Stau<span class="lang"> umfahren</span>';
    k.setAttribute('aria-label', fragt ? 'Doch kein Stau' :
      an ? 'Kein Stau, zurück auf die normale Strecke' : 'Stau umfahren');
  }

  // Wie weit weg ist der Stau? (v62, Florian 27.12.2026: „ist es dann nicht
  // relevant, wie weit der Stau vor mir in etwa ist?“) Ist er noch weg, kann
  // die Umfahrung an einer spaeteren Abfahrt beginnen; bei „Hier“ muss es die
  // naechste sein. Ohne Antwort gilt nach STAU_FRAGE „Hier“ - im Stau selbst
  // genuegt also weiter ein einziger Druck.
  var STAU_FRAGE = 5000, stauFrageUhr = null;
  // km: Taste; ab: Stellen der Sperren in Metern voraus. Weiter weg wird die
  // Schaetzung ungenauer, deshalb decken mehr Sperren ein laengeres Stueck ab.
  var STAU_STUFEN = [
    { km: 0, name: 'Hier', ab: [300, 900] },
    { km: 1, name: '1 km', ab: [1000, 1600] },
    { km: 2, name: '2 km', ab: [2000, 2600, 3200] },
    { km: 5, name: '5 km', ab: [4500, 5100, 5700, 6300] }
  ];
  function stauFrageZu() {
    clearTimeout(stauFrageUhr);
    if ($('stauwo').hidden) return;
    $('stauwo').hidden = true;
    stauKnopf();
  }
  function stauFragen() {
    var rest = (kumWeg[kumWeg.length - 1] || 0) - kumWeg[routenIndex(standort)];
    var stufen = STAU_STUFEN.filter(function (s) { return !s.km || s.ab[0] + 500 < rest; });
    if (stufen.length < 2) { ausweichenAb(STAU_STUFEN[0]); return; }
    var feld = $('stauwo');
    feld.innerHTML = '<span>Wie weit weg?</span>';
    stufen.forEach(function (s) {
      var b = document.createElement('button');
      b.textContent = s.name;
      if (!s.km) b.className = 'gleich';
      b.onclick = function () { stauFrageZu(); ausweichenAb(s); };
      feld.appendChild(b);
    });
    feld.hidden = false;
    stauKnopf();
    clearTimeout(stauFrageUhr);
    stauFrageUhr = setTimeout(function () { stauFrageZu(); ausweichenAb(STAU_STUFEN[0]); }, STAU_FRAGE);
  }
  function vorMirLeeren() {
    stauFrageZu();
    if (!sperren.some(istVorMir)) return;
    sperren = sperren.filter(function (sp) { return !istVorMir(sp); });
    schleichErzwingen = false;
    sperrenZeichnen();
    stoerfahne();
  }
  function ausweichenZurueck(satz) {
    vorMirLeeren();
    routeSatz = satz;
    if (sprache) { letzterText = ''; sagen(satz); }
    route();
  }
  // Lohnt sich die Umfahrung? Sie muss an den Stau-Stellen vorbeifuehren und
  // darf hoechstens AUSWEICH_MEHR laenger dauern als der bisherige Weg. Sonst
  // bleibt es beim bisherigen - in v60 schickte der Knopf einen auch fuer
  // zehn Minuten Stau ueber einen 27 Minuten laengeren Schleichweg.
  // `letzter`: es kommen keine Wege mehr nach, jetzt wird entschieden.
  // Verglichen wird mit demselben Mass wie `ausweich.min` (Fahrzeit plus
  // gemeldete Staus). zeit() taugt hier nicht: Sie rechnet Handsperren mit
  // 30 Minuten je Kreis, und schon eine Parallelstrasse am Rand des Kreises
  // liess eine 5 Minuten laengere Umfahrung durchfallen. Ob ein Weg durch die
  // Stau-Stellen fuehrt, prueft die 60-m-Abfrage.
  function umfahrungsZeit(v) { return v.min + stauVon(v, 0, false, true); }
  function ausweichPruefen(letzter) {
    if (!ausweich || !ausweich.offen) return;
    var zonen = sperren.filter(istVorMir), beste = -1;
    varianten.forEach(function (v, i) {
      if (zonen.some(function (sp) { return streckeImKreis(v.koord, sp.ort, 60) > 0; })) return;
      if (beste < 0 || umfahrungsZeit(v) < umfahrungsZeit(varianten[beste])) beste = i;
    });
    var mehr = beste < 0 ? Infinity : Math.round(umfahrungsZeit(varianten[beste]) - ausweich.min);
    if (mehr <= AUSWEICH_MEHR) {
      ausweich.offen = false;
      if (beste !== variante) variantenWaehlen(beste);
      var v = varianten[beste];
      // Weicht man unterwegs ab, soll dieselbe Art Weg weitergelten
      variantenWunsch = { marke: v.marke || '', km: v.km };
      info('Umfahrung gefunden' + (mehr > 0 ? ', ' + mehr + ' min länger' : '') +
           '. „Kein Stau“ bringt dich zurück.');
    } else if (letzter) {
      ausweichenZurueck('Umfahrung lohnt sich nicht, ich bleibe auf der Strecke.');
    }
  }

  function ausweichen() {
    if (!ziel || !routePunkte.length || !standort) { info('Erst ein Ziel setzen'); return; }
    if (!$('stauwo').hidden) { stauFrageZu(); return; }
    if (sperren.some(istVorMir)) { ausweichenZurueck('Kein Stau: zurück auf die normale Strecke.'); return; }
    stauFragen();
  }

  function ausweichenAb(stufe) {
    if (!ziel || !routePunkte.length || !standort) return;
    var idx = routenIndex(standort);
    var alt = varianten[variante];
    var lage = {
      min: (alt ? restMinuten(alt, kumWeg[idx]) : 0) + stauVorMir(Math.max(0, idx - 1)),
      wunsch: variantenWunsch, offen: true
    };
    var abHier = kumWeg[idx];
    stufe.ab.forEach(function (voraus) {
      for (var i = idx; i < routePunkte.length; i++) {
        if (kumWeg[i] - abHier >= voraus) {
          sperreHinzufuegen({ ort: routePunkte[i], radius: 200, minuten: 10,
                              text: 'Stau vor mir', quelle: 'hand' });
          return;
        }
      }
    });
    if (!sperren.some(istVorMir)) { info('Zu nah am Ziel für eine Umfahrung'); return; }
    // Eine Sperre in 5 km Entfernung darf nicht gleich als „weit weg“ verfallen
    sperren.filter(istVorMir).forEach(function (sp) {
      sp.weit = Math.max(AUSWEICH_WEIT, stufe.ab[stufe.ab.length - 1] + 2000);
    });
    ausweich = lage;
    schleichErzwingen = true;
    if (sprache) { letzterText = ''; sagen('Weiche aus'); }
    info('Weiche aus – suche Nebenstraßen …');
    route();
  }

  /* ------------------------------------------------------------------ Verkehr */
  // Eine automatische Sperre haelt, solange ihr Stau bestaetigt wird. Faellt
  // sie aus der Meldung, wird ihre EIGENE Stelle nachgemessen: erst wenn es
  // dort wieder frei ist UND sie seit HALTEN nicht mehr bestaetigt wurde,
  // faellt sie. Antwortet kein Dienst, haelt sie HALTEN_OHNE_DATEN.
  // Frueher fiel sie, sobald die Umfahrung selbst frei gemessen war - also
  // anderthalb Sekunden nach dem Umleiten -, und die Route kehrte mitten in
  // den Stau zurueck.
  var HALTEN = 10 * 60 * 1000;
  var HALTEN_OHNE_DATEN = 30 * 60 * 1000;
  // Mindestabstand verkehrsbedingter Neuberechnungen, in beide Richtungen
  var BREMSE = 120000;

  function istAuto(sp) { return sp.quelle !== 'hand'; }

  // Sperre still streichen, weil sie hinter uns liegt - ohne Neuberechnung,
  // fuer den Weg vor uns aendert sich nichts.
  function sperreStreichen(sp) {
    var i = sperren.indexOf(sp);
    if (i < 0) return;
    var aktuell = gerechneteNogos === nogoParameter();
    sperren.splice(i, 1);
    if (aktuell) gerechneteNogos = nogoParameter();
    sperrenZeichnen();
    stoerfahne();
  }

  // Durchfahrene Stoerungen fallen weg: war man einmal im Kreis, ist wieder
  // draussen und fuehrt der Weg voraus nicht mehr hinein, liegt der Stau
  // hinter einem. Die letzte Bedingung zaehlt bei den grossen Autobahn-
  // Kreisen (900 m): eine Umfahrung streift sie oft nur am Rand.
  function durchfahrenPruefen(ll) {
    sperren.slice().forEach(function (sp) {
      var d = abstand(ll, sp.ort);
      // „Stau vor mir“ gilt nur fuer den Moment: durchfahren, weit weg oder
      // alt - dann faellt er. Andere Handsperren bleiben, bis man sie loescht.
      if (istVorMir(sp) && (d > (sp.weit || AUSWEICH_WEIT) || Date.now() - sp.bestaetigt > AUSWEICH_HALTEN)) {
        sperreStreichen(sp);
        return;
      }
      if (!istAuto(sp) && !istVorMir(sp)) return;
      if (d < sp.radius) sp.drin = true;
      else if (sp.drin && d > sp.radius + 150 &&
               !streckeImKreis(routePunkte.slice(Math.max(0, lotIdx - 1)), sp.ort, sp.radius)) {
        sperreStreichen(sp);
      }
    });
  }

  // Das Ergebnis von Verkehr.messen am Vorschlag merken. `ab`: Meter, ab denen
  // gemessen wurde (unterwegs nur noch der Rest der Strecke).
  function messungMerken(v, m, ab) {
    if (!v || !m) return;
    v.mess = { bekannt: m.bekannt, minuten: m.minuten, laeufe: m.laeufe.map(function (l) {
      return { von: l.von + (ab || 0), bis: l.bis + (ab || 0), minuten: l.minuten,
               tempo: l.tempo, zu: l.zu, orte: l.orte };
    }) };
    v.messUm = Date.now();
    lageNr++;
  }

  // Verkehr auf mehreren Vorschlaegen zugleich messen. Laenger als `ms` wird
  // nicht gewartet - dann entscheiden die Meldungen wie bis v62.
  function wegeMessen(liste, ms) {
    var offen = liste.filter(function (v) { return v && !gemessen(v); });
    if (modus === 'rad' || !verkehrAn || !tomtomKey || !offen.length) return Promise.resolve(false);
    var km = offen.reduce(function (a, v) { return Math.max(a, v.km); }, 0);
    return Promise.race([
      window.Verkehr.messen(offen.map(function (v) { return v.koord; }), tomtomKey, Math.min(km + 1, 30)),
      new Promise(function (f) { setTimeout(function () { f({ ausfall: true }); }, ms || 2500); })
    ]).then(function (m) {
      if (m.ausfall) return false;
      offen.forEach(function (v, i) { messungMerken(v, m[i], 0); });
      return true;
    }).catch(function () { return false; });
  }

  // Gemessene Staus mit den gemerkten Ketten abgleichen (`vorne`: die Strecke
  // vor uns). Derselbe Stau, keine 300 m entfernt, bestaetigt seine Kreise;
  // ist er deutlich gewachsen oder geschrumpft, ersetzt die neue Messung sie
  // still. Zurueck kommt nur wirklich Neues.
  var kettenNr = 0;
  function kettenBilden(kreise) {
    var ketten = {};
    kreise.forEach(function (st) { (ketten[st.lauf] = ketten[st.lauf] || []).push(st); });
    return Object.keys(ketten).map(function (nr) {
      kettenNr++;
      ketten[nr].forEach(function (st) { st.kette = 'k' + kettenNr; });
      return ketten[nr];
    });
  }
  function minutenSumme(liste) { return liste.reduce(function (a, s) { return a + s.minuten; }, 0); }
  function kettenAbgleichen(kreise, vorne, jetzt) {
    var neu = [];
    var drauf = sperren.filter(function (sp) { return sp.weg && streckeImKreis(vorne, sp.ort, 60) > 0; });
    kettenBilden(kreise).forEach(function (teile) {
      var alt = drauf.filter(function (sp) {
        return teile.some(function (st) { return abstand(st.ort, sp.ort) < 300; });
      });
      if (!alt.length) { neu = neu.concat(teile); return; }
      var vorher = minutenSumme(alt);
      if (Math.abs(minutenSumme(teile) - vorher) >= Math.max(1.5, vorher * 0.3)) {
        sperren = sperren.filter(function (sp) { return alt.indexOf(sp) < 0; });
        teile.forEach(sperreHinzufuegen);
      } else {
        alt.forEach(function (sp) { sp.bestaetigt = jetzt; });
      }
    });
    return neu;
  }
  // Vor der ersten Auswahl: die Staus ALLER gemessenen Vorschlaege als Kreise
  // merken, damit die Umfahrung nicht in den naechsten fuehrt. Gibt zurueck,
  // wie viele dazukamen.
  var KREISE_MAX = 60;
  function stausMerken(liste) {
    var dazu = 0;
    liste.forEach(function (v) {
      if (!gemessen(v)) return;
      kettenBilden(window.Verkehr.stoerungenAus(v.mess, v.koord, 0)).forEach(function (teile) {
        teile.forEach(function (st) {
          if (sperren.length >= KREISE_MAX ||
              sperren.some(function (sp) { return abstand(sp.ort, st.ort) < Math.max(150, sp.weg ? 0 : sp.radius); })) return;
          sperreHinzufuegen(st);
          dazu++;
        });
      });
    });
    return dazu;
  }

  // „Stau voraus, 4 Minuten.“ wartet, bis feststeht, was daraus folgt - dann
  // kommt beides in EINEM Satz (stauSagen, aus route() oder von hier).
  var stauSatz = '', stauSatzMin = 0;
  // `neueRoute`: Es aendert sich etwas, das wird immer gesagt. Ein kleiner Stau,
  // an dem sich nichts aendern laesst, ist keine Ansage wert - er steht unten
  // in der Ankunftszeile.
  function stauSagen(folge, neueRoute) {
    var satz = stauSatz, min = stauSatzMin;
    stauSatz = ''; stauSatzMin = 0;
    if (!sprache || angekommen || (!neueRoute && (!satz || min < 4))) return;
    letzterText = '';
    sagen((satz ? satz + ' ' : '') + folge);
  }

  function verkehrPruefen(stillschweigend) {
    if (modus === 'rad' || angekommen || ruhe) return;   // Stau interessiert das Rad nicht
    if (!verkehrAn || !routePunkte.length || verkehrLaeuft) return;
    verkehrLaeuft = true;
    letzterVerkehr = Date.now();
    $('k-verkehr').classList.add('an');
    if (!stillschweigend) info('Prüfe Verkehrslage auf den nächsten Kilometern …');
    function fertig() {
      verkehrLaeuft = false;
      $('k-verkehr').classList.remove('an');
    }

    // Nur den Teil vor uns betrachten - hinter uns liegende Staus sind egal.
    var ab = standort ? routenIndex(standort) : 0;
    var vorne = routePunkte.slice(ab);
    if (vorne.length < 2) { fertig(); return; }
    var weg = varianten[variante], abMeter = kumWeg[ab] || 0;
    if (weg && weg.koord !== routePunkte) weg = null;

    // Vorausschau: 30 km (weiter vorn aendert sich die Lage bis zum
    // Eintreffen ohnehin). Ist der Rest kuerzer, wird er GANZ geprueft -
    // sonst faellt ausgerechnet der zaehe Zielbereich durchs Raster.
    var restKm = ((kumWeg[kumWeg.length - 1] || 0) - abMeter) / 1000;
    var sichtKm = Math.min(restKm + 1, 30);
    var grenze = grenzMinuten(weg ? restMinuten(weg, abMeter) : restKm * 1.5);

    var neu = [];
    window.Verkehr.alleStoerungen(vorne, routeRefs, tomtomKey, grenze, sichtKm)
      .then(function (stoerungen) {
        var jetzt = Date.now();
        messungMerken(weg, stoerungen.messung, abMeter);
        verkehrLuecke = (stoerungen.ausfall || []).join(', ');
        hindernisse = stoerungen.hinweise || [];
        hindernisseZeichnen();

        // 1. Gemeldetes mit den Sperren abgleichen: derselbe Stau bestaetigt
        //    seine Sperre, ein neuer bekommt eine. 500 m Spielraum, weil die
        //    TomTom-Messpunkte mit jeder Pruefung ein Stueck weiterwandern.
        neu = kettenAbgleichen(stoerungen.filter(function (st) { return st.weg; }), vorne, jetzt);
        stoerungen.forEach(function (st) {
          var alt = null;
          if (st.weg) return;
          sperren.forEach(function (sp) {
            if (!alt && istAuto(sp) && !sp.weg &&
                abstand(sp.ort, st.ort) < Math.max(Math.max(sp.radius, st.radius || 0) * 1.2, 500)) alt = sp;
          });
          if (!alt) { neu.push(st); return; }
          alt.bestaetigt = jetzt;
          // Nur deutliche Aenderungen uebernehmen. Jede Messung schwankt ein
          // wenig - wuerde jede das Gewicht verschieben, rechnete die Route
          // alle drei Minuten neu und sagte jedes Mal wieder an.
          var gesamt = st.gesamtMinuten || st.minuten;
          if (!!st.hart !== alt.hart ||
              Math.abs(st.minuten - alt.minuten) >= Math.max(2, alt.minuten * 0.25) ||
              Math.abs(gesamt - alt.gesamt) >= Math.max(2, alt.gesamt * 0.25)) {
            alt.minuten = st.minuten;
            alt.gesamt = gesamt;
            alt.hart = !!st.hart;
            alt.text = st.text || alt.text;
            alt.gewicht = gewichtAus(alt);
          }
        });

        // 2. Nicht gemeldete Sperren an ihrer eigenen Stelle nachmessen. Die
        //    Pruefung lief nur entlang der Route - und die fuehrt bei einer
        //    Umfahrung gerade NICHT durch den Stau. Weit hinter uns: weg.
        var offen = [];
        sperren.slice().forEach(function (sp) {
          if (!istAuto(sp) || sp.bestaetigt === jetzt) return;
          if (standort && abstand(standort, sp.ort) > 25000) sperreStreichen(sp);
          else offen.push(sp);
        });
        return window.Verkehr.nachmessen(offen, tomtomKey).then(function (befunde) {
          offen.forEach(function (sp, k) {
            if (befunde[k] === 'stau') { sp.bestaetigt = jetzt; return; }
            var frist = befunde[k] === 'frei' ? HALTEN : HALTEN_OHNE_DATEN;
            if (jetzt - sp.bestaetigt < frist) return;       // haelt noch
            var j = sperren.indexOf(sp);
            if (j >= 0) sperren.splice(j, 1);
          });
          neu.forEach(sperreHinzufuegen);
          sperrenZeichnen();
          stoerfahne();
          return stoerungen;
        });
      })
      .then(function (stoerungen) {
        fertig();
        var autos = sperren.filter(istAuto).length;
        if (!stillschweigend && !neu.length) {
          if (!stoerungen.length && verkehrLuecke) {
            info('Verkehrsdaten gerade nicht verfügbar (' + verkehrLuecke + ')');
          } else if (autos) {
            info('Verkehrslage unverändert' + (stauAufRoute(ab) ? '' : ' – Umfahrung bleibt'));
          } else {
            var etwas = stauAufRoute(ab);
            info(tomtomKey ? (etwas ? 'Etwas dichter Verkehr: +' + etwas + ' min, eine Umfahrung lohnt sich nicht'
                                    : 'Freie Fahrt auf deiner Strecke')
                           : 'Keine Autobahn-Störung. Für Staus auf Land- und '
                             + 'Stadtstraßen fehlt der TomTom-Schlüssel.');
          }
        }
        if (neu.length) {
          // Eine Kette von Kreisen ist EIN Stau
          var gesehen = {}, orte = neu.filter(function (st) {
            if (!st.kette) return true;
            if (gesehen[st.kette]) return false;
            return (gesehen[st.kette] = true);
          });
          var min = Math.round(minutenSumme(neu));
          uhrStauMelden(orte, min);
          stauSatz = orte.length > 1 ? orte.length + ' Störungen voraus, zusammen ' + min + ' Minuten.'
                   : min ? 'Stau voraus, ' + min + (min === 1 ? ' Minute.' : ' Minuten.') : 'Sperrung voraus.';
          stauSatzMin = neu.some(function (s) { return s.hart; }) ? 99 : min;
        }
        // Neu, geaendert, aufgeloest - oder eine frueher gebremste Rechnung,
        // die noch aussteht: das erledigt die gebremste Neuberechnung.
        verkehrsNeuberechnung();
      })
      .catch(function () {
        fertig();
        info('Verkehrsdienst antwortet nicht');
      });
  }

  // Verkehrsbedingt neu rechnen - hoechstens alle zwei Minuten, und zwar in
  // BEIDE Richtungen (Stau kommt, Stau geht). Was in die Sperrfrist faellt,
  // wird nachgeholt statt verworfen: frueher blieb es einfach liegen, dann
  // standen die Sperren in der Liste, die Route fuehrte aber weiter mitten
  // durch den Stau.
  function verkehrsNeuberechnung() {
    clearTimeout(bremsTimer);
    bremsTimer = null;
    if (!ziel || !standort || angekommen || ruhe) return;
    if (nogoParameter() === gerechneteNogos) { stauSagen('Die Strecke bleibt die schnellste.'); return; }
    // Sucht er gerade selbst eine andere Route aus, nicht dazwischenfunken
    if (angebot) { bremsTimer = setTimeout(verkehrsNeuberechnung, 10000); return; }
    // Seine eigene Wahl gilt, bis dort deutlich mehr Stau steht als vorher
    if (wunschFest && varianten[variante]) {
      var idx = routenIndex(standort), drauf = stauVon(varianten[variante], idx, true);
      var rest = restMinuten(varianten[variante], kumWeg[idx]);
      if (drauf < wunschFest.stau + Math.max(3, grenzMinuten(rest))) {
        wunschFest.stau = Math.min(wunschFest.stau, drauf);
        gerechneteNogos = nogoParameter();
        stauSagen('Ich bleibe auf deiner Route.');
        return;
      }
    }
    var warten = letzteVerkehrsRoute + BREMSE - Date.now();
    if (warten > 0) {
      if (stauSatzMin >= 4) stauSagen('Ich suche gleich eine Umfahrung.');
      bremsTimer = setTimeout(verkehrsNeuberechnung, warten);
      return;
    }
    letzteVerkehrsRoute = Date.now();
    verkehrsAnlass = true;
    route();
  }

  // Feste Blitzer fuer die naechsten 25 km ab dem Standort. Naehert man sich
  // dem Ende des geladenen Stuecks, kommt das naechste dazu - vorher gab es
  // nach km 25 keine Warnung mehr.
  var blitzBisS = 0;
  function blitzerNachladen(melden) {
    if (modus !== 'auto' || !routePunkte.length) return;
    var pos = standort ? lotAufStrecke(standort) : null;
    if (pos && pos.d > 150) pos = null;
    var fuer = routePunkte;
    blitzBisS = (pos ? pos.s : 0) + 25000;   // sofort: bei Fehlern keine Anfrage-Flut
    window.Verkehr.blitzerLaden(routePunkte.slice(pos ? pos.idx - 1 : 0), 25).then(function (b) {
      if (routePunkte !== fuer) return;      // inzwischen andere Route
      blitzer = b;
      blitzerZeichnen();
      naviMelden();
      if (melden && b.length) info($('status').textContent + ' · ' + b.length + ' Blitzer');
    });
  }

  // Blitzer im Umkreis, wenn kein Ziel gesetzt ist. Neu geholt, sobald man
  // 3 km weiter ist oder 10 Minuten vergangen sind (mobile Blitzer kommen
  // und gehen). Mit Route uebernimmt blitzerNachladen.
  var umLetzt = null, umZeit = 0, umLaeuft = false;
  function blitzerPflegen(ll) {
    if (!blitzWarnen || modus !== 'auto') return;
    if (ziel && routePunkte.length) { umLetzt = null; return; }
    if (umLaeuft) return;
    var jetzt = Date.now();
    if (umLetzt && abstand(ll, umLetzt) < 3000 && jetzt - umZeit < 600000) return;
    umLaeuft = true; umLetzt = ll; umZeit = jetzt;
    window.Verkehr.blitzerUmher(ll, 7).then(function (b) {
      umLaeuft = false;
      if (ziel && routePunkte.length) return;   // inzwischen Route da
      blitzer = b;
      blitzerZeichnen();
      naviMelden();
    }, function () {
      // Abfrage misslungen (Funkloch, atudo bremst): die Gegend NICHT als
      // erledigt merken. Sonst schweigt der Warner hier zehn Minuten weiter,
      // obwohl das Netz nach ein paar Sekunden wieder da ist.
      umLaeuft = false; umLetzt = null;
    });
  }

  var VERKEHR_TAKT = 120000;
  function verkehrTaktStarten() {
    clearInterval(verkehrTimer);
    // Alle zwei Minuten (bis v62 drei). Eine Prüfung kostet auf 20 km etwa
    // zehn kleine TomTom-Kacheln; das Freikontingent reicht so für rund
    // 300 Stunden Fahrt im Monat.
    verkehrTimer = setInterval(function () {
      if (!ziel || !routePunkte.length || !standort || angekommen || ruhe) return;
      var v = varianten[variante];
      if (!routeRefs.length && v && v.messages) {
        // Kennungen nachholen, falls die Auskunft beim ersten Mal klemmte
        window.Verkehr.refsErmitteln(v.messages || null, routePunkte).then(function (refs) {
          routeRefs = refs;
          verkehrPruefen(true);
        });
      } else verkehrPruefen(true);
    }, VERKEHR_TAKT);
  }

  /* ------------------------------------------------------------------ Blitzer */
  function blitzerZeichnen() {
    blitzMarken.forEach(function (mk) { mk.remove(); });
    blitzMarken = [];
    if (!blitzWarnen || modus === 'rad') return;
    blitzer.forEach(function (b) {
      var el = document.createElement('div');
      el.className = 'blitz-punkt' + (b.mobil ? ' mobil' : '');
      el.textContent = b.tempo || '!';
      blitzMarken.push(new maplibregl.Marker({ element: el, rotationAlignment: 'viewport' })
        .setLngLat(m(b.ort)).addTo(karte));
    });
  }

  // Blitzer-Marken in `gesagt` tragen die Uhrzeit der Warnung und verfallen
  // nach zehn Minuten. Vorher galten sie, solange die Seite lebte - in der
  // Werkstatt-App also tagelang: auf der Hausstrecke kam jeder Blitzer genau
  // einmal und danach nie wieder.
  var BLITZ_VERGESSEN = 600000, blitzAufgeraeumt = 0;
  function blitzGesagt(k) {
    var w = gesagt[k];
    return typeof w === 'number' ? Date.now() - w < BLITZ_VERGESSEN : !!w;
  }
  function blitzVergessen() {
    var jetzt = Date.now();
    if (jetzt - blitzAufgeraeumt < 60000) return;
    blitzAufgeraeumt = jetzt;
    var weg = false;
    Object.keys(gesagt).forEach(function (k) {
      if (k.indexOf('blitz') === 0 && typeof gesagt[k] === 'number' &&
          jetzt - gesagt[k] >= BLITZ_VERGESSEN) { delete gesagt[k]; weg = true; }
    });
    // Die App (NaviKern) behielte die Marke sonst: navi.route ersetzt ihre
    // Liste, navi.gesagt ergaenzt sie nur
    if (weg) naviMelden();
  }

  // Warnt nur vor Blitzern, auf die man wirklich zufährt. OSM hält bei vielen
  // Standorten die Messrichtung fest; wo sie fehlt, wird über den Kurs
  // entschieden, um Gegenrichtungs-Fehlalarme zu vermeiden.
  function blitzPruefen(ll) {
    blitzVergessen();
    if (!blitzWarnen || modus === 'rad' || !blitzer.length) { $('blitzfahne').hidden = true; return; }
    // Sichtweite nach Tempo statt fester 500 m: bei 100 km/h waren 500 m nur
    // 18 Sekunden, die Ansage bei 350 m gerade 12 - zu knapp, um noch ruhig
    // vom Gas zu gehen. 25 Sekunden Vorlauf sind bei 100 km/h knapp 700 m,
    // in der Stadt bleiben es die 500 m.
    var sicht = Math.max(500, tempoKmh / 3.6 * 25);
    var naechster = null, nd = Infinity;
    blitzer.forEach(function (b) {
      var d = abstand(ll, b.ort);
      if (d > sicht || d >= nd) return;
      if (kurs !== null) {
        // Liegt der Blitzer ungefähr voraus?
        if (window.Verkehr.winkelDiff(window.Verkehr.peilung(ll, b.ort), kurs) > 65) return;
        if (b.richtung.length &&
            !b.richtung.some(function (r) { return window.Verkehr.winkelDiff(r, kurs) < 60; })) return;
      }
      naechster = b; nd = d;
    });
    var f = $('blitzfahne');
    if (!naechster) { f.hidden = true; return; }
    f.hidden = false;
    f.textContent = '📷 ' + (naechster.mobil ? 'Mobiler Blitzer' : 'Blitzer') +
                    ' in ' + Math.round(nd / 10) * 10 + ' m' +
                    (naechster.tempo ? ' · Tempo ' + naechster.tempo : '');
    // Zwei Ansagen wie beim Abbiegen: eine mit Vorlauf, dann kurz davor noch
    // einmal. Bis v50 gab es nur die erste (bei 0,75 x Sichtweite, bei
    // 100 km/h also schon 520 m vorher) - danach Funkstille, und am Kasten
    // selbst wusste man nicht mehr, ob er noch kommt. Die Schwellen sind
    // genau die der Abbiege-Ansagen (ansagePruefen), damit sich das Navi
    // ueberall gleich anfuehlt: 250 m in der Stadt, nach Tempo gestreckt.
    var vor = Math.max(250, tempoKmh * 4.5);     // ~16 s Vorlauf
    var nah = Math.max(60, tempoKmh * 1.2);      // ~4 s, direkt davor
    var kVor = 'blitz' + naechster.ort[0].toFixed(5);
    var kNah = 'blitznah' + naechster.ort[0].toFixed(5);
    if (nd < vor && !blitzGesagt(kVor)) {
      blitzMarkieren(naechster, 'blitz');
      // Kam der Blitzer erst spaet in die Liste (Nachladen, GPS wieder da),
      // ist die Vorwarnung zugleich die Nahwarnung - nicht zweimal reden.
      if (nd < nah * 2) blitzMarkieren(naechster, 'blitznah');
      // Gleicher Wortlaut wie beim vorigen Blitzer ("Achtung, Blitzer. Tempo
      // 50") ist trotzdem eine neue Warnung - die Wiederholsperre in sagen()
      // schluckte sie bisher
      letzterText = '';
      sagen('Achtung, ' + (naechster.mobil ? 'mobiler Blitzer' : 'Blitzer') +
            (naechster.tempo ? '. Tempo ' + naechster.tempo : ' voraus'));
      // Die Uhr warnt auch ohne Ansage. Gleiche Kennung wie in der App (NaviKern):
      // warnen beide, vibriert es trotzdem nur einmal.
      uhrEreignis('blitzer', {
        kennung: uhrFahrt + '-' + kVor, meter: Math.round(nd),
        text: (naechster.mobil ? 'Mobiler Blitzer' : 'Blitzer') + (naechster.tempo ? ' · Tempo ' + naechster.tempo : '')
      });
    } else if (!naechster.mobil && nd < nah && !blitzGesagt(kNah)) {
      // Nur feste Kaesten: ihr Standort kommt aus OSM und stimmt auf wenige
      // Meter. Bei gemeldeten mobilen Blitzern waere "in 50 Metern" eine
      // Genauigkeit, die die Meldung nicht hat.
      blitzMarkieren(naechster, 'blitznah');
      letzterText = '';
      sagen('Fester Blitzer in ' + sprechWeg(nd));
      uhrEreignis('blitzer', {
        kennung: uhrFahrt + '-' + kNah, meter: Math.round(nd),
        text: 'Fester Blitzer in ' + wegText(nd)
      });
    }
  }

  /* ------------------------------------------------- Baustellen, Hindernisse */
  function hindernisseZeichnen() {
    hindMarken.forEach(function (mk) { mk.remove(); });
    hindMarken = [];
    if (modus === 'rad') return;
    hindernisse.forEach(function (h) {
      var el = document.createElement('div');
      el.className = 'hind-punkt';
      el.textContent = h.art === 'baustelle' ? '🚧' : '⚠';
      el.title = h.text || '';
      hindMarken.push(new maplibregl.Marker({ element: el, rotationAlignment: 'viewport' })
        .setLngLat(m(h.ort)).addTo(karte));
    });
  }

  // Einmal je Stelle ansagen, mit dem Vorlauf der Abbiege- und Blitzer-
  // Ansagen. Die Marke haelt eine halbe Stunde: eine Baustelle steht
  // wochenlang, auf der Hausstrecke soll sie trotzdem jeden Tag einmal kommen.
  var HIND_VERGESSEN = 1800000;
  function hindernisPruefen(ll) {
    if (modus === 'rad' || !hindernisse.length) return;
    if (naviNativ && document.hidden) return;   // hinten spricht die App - nichts verbrauchen
    var jetzt = Date.now(), vor = Math.max(250, tempoKmh * 4.5);
    var naechstes = null, nd = Infinity;
    hindernisse.forEach(function (h) {
      var d = abstand(ll, h.ort);
      if (d > vor || d >= nd) return;
      if (jetzt - (hindGesagt[h.ort.join()] || 0) < HIND_VERGESSEN) return;
      if (kurs !== null) {
        if (window.Verkehr.winkelDiff(window.Verkehr.peilung(ll, h.ort), kurs) > 65) return;
        // Fahrtrichtung der Strecke an der Stelle - sonst Gegenfahrbahn
        if (h.kurs != null && window.Verkehr.winkelDiff(h.kurs, kurs) > 60) return;
      }
      naechstes = h; nd = d;
    });
    if (!naechstes) return;
    // Eine Baustelle steht oft mehrfach in der Liste (je Abschnitt, Landes-
    // und Autobahnmeldung) - alles in der Naehe gilt mit als gesagt
    hindernisse.forEach(function (x) {
      if (abstand(x.ort, naechstes.ort) < 300) hindGesagt[x.ort.join()] = jetzt;
    });
    letzterText = '';
    sagen(naechstes.art === 'baustelle' ? 'Baustelle voraus' : 'Achtung, Hindernis');
  }

  // Eintraege an derselben Stelle (je Fahrtrichtung einer, doppelt gemeldet)
  // gelten mit als gewarnt - 80 m wie beim Entdoppeln. `blitzVergessen`
  // raeumt beide Praefixe auf, es filtert auf 'blitz' am Anfang.
  function blitzMarkieren(b, praefix) {
    var jetzt = Date.now();
    blitzer.forEach(function (x) {
      if (abstand(x.ort, b.ort) < 80) gesagt[praefix + x.ort[0].toFixed(5)] = jetzt;
    });
  }

  /* ------------------------------------------------------------------ Profil */
  // Das eigene Profil wird beim ersten Start zu BRouter hochgeladen und die
  // Kennung gemerkt. BRouter räumt hochgeladene Profile irgendwann weg -
  // deshalb bei einem Fehlschlag einmal neu hochladen.
  var PROFIL_VERSION = '4';   // bei jeder Aenderung an umfahrung.brf hochzaehlen
  function profilBesorgen(erzwingen) {
    var gemerkt = geholt('profilid', '');
    if (geholt('profilv', '') !== PROFIL_VERSION) { gemerkt = ''; merken('profilv', PROFIL_VERSION); }
    if (gemerkt && !erzwingen) { profilId = gemerkt; return Promise.resolve(profilId); }
    return hol(PROFIL_DATEI, 15000)
      .then(function (r) { return r.text(); })
      .then(function (txt) {
        return hol(BROUTER + '/profile', 20000, { method: 'POST', body: txt });
      })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d.profileid) throw new Error('kein Profil');
        profilId = d.profileid;
        merken('profilid', profilId);
        return profilId;
      })
      .catch(function () {
        // Auch die gemerkte Kennung wegwerfen - sonst liefert der naechste
        // Aufruf wieder die alte, tote Kennung und es entsteht eine Schleife
        // aus Fehlversuch und Neuversuch.
        merken('profilid', '');
        profilId = ERSATZPROFIL;
        return profilId;
      });
  }

  /* ----------------------------------------------------------------- Routing */
  function zielSetzen(lat, lon, name) {
    ziel = [lat, lon];
    zielName = name || '';
    // Neue Fahrt: Was auf der alten gewaehlt oder erreicht war, gilt nicht
    // mehr. Der Wunsch blieb bis v62 haengen - wer gestern „Schleichweg“
    // angetippt hatte, bekam ihn heute zu jedem Ziel vorausgewaehlt.
    variantenWunsch = null; wunschFest = null; stauSatz = '';
    clearTimeout(bremsTimer); bremsTimer = null; letzteVerkehrsRoute = 0;
    angekommen = false;
    angebotZu();
    ruheEnde();
    if (zielMarke) zielMarke.remove();
    var zEl = document.createElement('div');
    zEl.className = 'ziel-punkt';
    zEl.textContent = '🏁';
    zielMarke = new maplibregl.Marker({ element: zEl, rotationAlignment: 'viewport', anchor: 'bottom' })
      .setLngLat(m(ziel)).addTo(karte);
    $('suche').value = (name || '').split(',')[0];
    $('suche-loeschen').hidden = false;
    if (name && name !== 'Kartenpunkt') zielMerken(name, lat, lon);
    fahrtMerken();
    // Neues Ziel, neue Lage: Staus der alten Strecke nicht mitschleppen
    sperrenLeeren('autobahn'); sperrenLeeren('tomtom'); sperrenLeeren('tic');
    vorMirLeeren();
    // Gewaehlt heisst losfahren: Karte folgt, Zielfeld macht Platz
    naviOffenBis = 0;
    folgenSetzen(true);
    // Auch unterwegs: zum neuen Ziel alle Vorschlaege, vorher gemessen
    alternativenGewuenscht = true;
    route();
  }

  // Die Fahrt ueberlebt ein Neuladen der Seite (in der App "Werkstatt"
  // beendet iOS sie bei gesperrtem Bildschirm manchmal): Ziel und
  // Zwischenziele liegen im Speicher und kommen beim Start zurueck - solange
  // die Fahrt keine FAHRT_HALTEN ruht und das Ziel nicht erreicht ist.
  var FAHRT_HALTEN = 30 * 60 * 1000, fahrtGemerkt = 0;
  function fahrtMerken() {
    fahrtGemerkt = Date.now();
    merken('fahrt', ziel ? JSON.stringify({ ziel: ziel, name: zielName, stopps: stopps, t: fahrtGemerkt }) : '');
  }
  function fahrtHolen() {
    var f = null;
    try { f = JSON.parse(geholt('fahrt', '') || 'null'); } catch (e) {}
    if (!f || !f.ziel || f.ziel.length !== 2 || Date.now() - (f.t || 0) > FAHRT_HALTEN) {
      merken('fahrt', '');
      // Lief in der App noch die Hintergrund-Navi weiter (Seite war weg), hier endet sie
      if (naviNativ) window.funkNativ.navi.ende().catch(function () {});
      return;
    }
    stopps = (f.stopps || []).filter(function (sp) { return sp && sp.ort && sp.ort.length === 2; });
    stoppMarkenZeichnen(); stoppListeZeichnen();
    zielSetzen(f.ziel[0], f.ziel[1], f.name);
    zielPruefen(f.ziel[0], f.ziel[1], f.name);
  }

  function zielMerken(n, lat, lon) {
    var liste = [];
    try { liste = JSON.parse(geholt('ziele', '[]')); } catch (e) {}
    // Mit Anschrift merken ("Fressnapf, Hügelstraße 7, Tübingen") - sonst
    // stehen zwei Fressnäpfe ununterscheidbar unter den letzten Zielen
    liste = [{ n: n, lat: lat, lon: lon }].concat(
      liste.filter(function (z) {
        return z.n !== n && abstand([z.lat, z.lon], [lat, lon]) > 60;
      })).slice(0, 6);
    merken('ziele', JSON.stringify(liste));
  }

  function zielLoeschen() {
    setTimeout(naviModusPruefen, 0);
    angebotZu();
    variantenWunsch = null; wunschFest = null; stauSatz = '';
    angekommen = false; vergleichsweg = null;
    laeuft++;                             // eine laufende Rechnung gilt nicht mehr
    ziel = null; zielName = ''; varianten = []; hinweise = [];
    routePunkte = []; routeRefs = []; blitzer = []; blitzBisS = 0;
    hindernisse = []; hindernisseZeichnen();
    fahrtMerken();
    uhrEnde(); uhrFahrt = 0;
    naviMelden();
    if (zielMarke) { zielMarke.remove(); zielMarke = null; }
    routenZeichnen();
    blitzerZeichnen();
    sperrenLeeren('autobahn'); sperrenLeeren('tomtom'); sperrenLeeren('tic');
    vorMirLeeren(); routeSatz = '';
    clearTimeout(bremsTimer); bremsTimer = null;
    gerechneteNogos = null; verkehrLuecke = '';
    $('varianten').hidden = true;
    $('banner').hidden = true;
    $('blitzfahne').hidden = true;
    $('suche').value = '';
    $('suche-loeschen').hidden = true;
    $('vorschlaege').hidden = true;
    hausnrSchliessen();
    favSchliessen();
    ersatzfahne(false);
    fahrmodusAnwenden();
    info('Ziel gelöscht');
  }

  // Zwischenziele, die noch vor uns liegen. Ein erreichtes (positionNeu setzt
  // `da`) darf keine Neuberechnung mehr zurueckholen.
  function wegpunkte() {
    return [standort].concat(stopps.filter(function (s) { return !s.da; })
                                   .map(function (s) { return s.ort; }), [ziel]);
  }

  // Wie teuer das Profil kleine Strassen rechnet (`kleinmalus` in
  // umfahrung.brf, ohne Angabe 2 = freie Fahrt). Liegt Stau an, muessen
  // Seitenstrassen erreichbar bleiben: 1. Beim Schleichweg sind sie der
  // Zweck: 0. Der Vergleichsweg durch den Stau rechnet wie bei freier Fahrt.
  function kleinMalus(k, zonen) {
    if (modus === 'rad' || k.profil) return '';
    if (schleichErzwingen || k.schleich || k.marke === 'Schleichweg') return '&profile:kleinmalus=0';
    return !k.durch && (zonen || feldwegeFrei) ? '&profile:kleinmalus=1' : '';
  }

  // Aus der Antwort des Rechners wird ein Vorschlag. Die Minuten bleiben
  // ungerundet (seit v63): Gerundet galten zwei Wege als gleich schnell, die
  // eine halbe Minute auseinanderlagen, und der Zufall entschied.
  function wegAus(e) {
    var f = e && e.geo && e.geo.features && e.geo.features[0];
    if (!f || !f.geometry || !f.geometry.coordinates) return null;
    var pr = f.properties || {};
    return {
      marke: e.marke, zusatz: e.zusatz, teuer: e.teuer,
      koord: f.geometry.coordinates.map(function (c) { return [c[1], c[0]]; }),
      hinweise: pr.voicehints || [],
      km: parseInt(pr['track-length'] || 0, 10) / 1000,
      min: parseInt(pr['total-time'] || 0, 10) / 60,
      auf: parseInt(pr['filtered ascend'] || 0, 10),
      messages: pr.messages || null,
      art: streckenArt(pr.messages)
    };
  }

  // Eine einzelne Anfrage an den eigenen Rechner, ausserhalb der grossen
  // Kette in route(): fuer die zweite Runde bei Stau und fuer „Andere Route“.
  // Kommt nichts, gibt es eben einen Vorschlag weniger (null).
  function wegHolen(punkte, k, zonen, ms) {
    function frag(z) {
      return hol(BROUTER_EIGEN + '?lonlats=' + punkte.map(function (p) { return p[1] + ',' + p[0]; }).join('|') +
                 '&profile=' + (k.profil || EIGEN_PROFIL) + '&format=geojson&timode=2' + richtungFrage() +
                 k.zusatz + kleinMalus(k, z) + wegeFrage() + z, ms);
    }
    return frag(zonen).then(function (r) {
      if (r.status !== 400) return r;
      return r.text().then(function (txt) { return /restricted area/i.test(txt) ? frag(nogosWeich(zonen)) : r; });
    }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (g) { return g ? wegAus({ geo: g, marke: k.marke, zusatz: k.zusatz }) : null; })
      .catch(function () { return null; });
  }
  // Wege-Schalter nur im Auto-Modus - das trekking-Profil kennt die
  // Parameter nicht und BRouter bricht bei unbekannten Namen ab
  function wegeFrage() {
    return modus === 'rad' ? '' : (feldwegeFrei ? '&profile:feldwege_frei=1' : '') +
                                  (schotterOk ? '&profile:schotter_ok=1' : '');
  }
  // Unterwegs die Fahrtrichtung mitgeben: sonst beginnt die Route nach
  // einer Abweichung gern hinter dem Auto ("hinten herum"), ohne Ansage
  // zum Wenden - und nach 40 s heisst es wieder "neu berechnet".
  function richtungFrage() {
    return ((fahrmodus || unterwegs) && kurs !== null && tempoKmh > 10) ? '&heading=' + Math.round(kurs) : '';
  }

  // Lohnt es sich, unterwegs wegen des Verkehrs umzusteigen? Verglichen wird
  // der Rest der laufenden Route mit dem neuen Weg, beides samt gemessenem
  // Stau und Zuschlag fuer kleine Strassen. Der neue muss spuerbar besser
  // sein, sonst springt die Fuehrung bei jeder Schwankung hin und her.
  // Ergebnis: gewonnene Minuten - oder null fuers Bleiben.
  function umstiegsGewinn(alt, neu, preis) {
    var pos = standort && alt && alt.koord === routePunkte ? lotAufStrecke(standort) : null;
    if (!pos || pos.d > 100) return Infinity;                   // nicht mehr auf der alten
    var ab = Math.max(0, pos.idx - 1);
    var rest = restMinuten(alt, pos.s);
    var bleiben = rest + stauVon(alt, ab, true) + preis * kleinRest(alt, pos.s);
    if (bleiben - wahlWert(neu, preis) < Math.max(1.5, rest * 0.08)) return null;
    return rest + stauVon(alt, ab) - neu.min - stauVon(neu);
  }

  function route() {
    if (!ziel || angekommen) return;
    if (!standort) { info('Warte auf Standort …'); return; }
    angebotZu();
    var lauf = ++laeuft;
    info('Berechne Route …');

    var punkte = wegpunkte();
    var ll = punkte.map(function (p) { return p[1] + ',' + p[0]; }).join('|');
    var nogosRoh = nogoParameter();        // zum Merken, womit gerechnet wurde
    var nogos = nogoParameter(false, punkte);

    var radfahrt = modus === 'rad';
    var ohneStau = radfahrt ? nogos : nogoParameter(true, punkte);
    var ausVerkehr = verkehrsAnlass;       // wegen Stau neu gerechnet?
    verkehrsAnlass = false;

    // Waehrend der Fahrt (Abweichung, Stauwechsel) braucht es KEINE
    // Auswahl - nur den besten Weg. Das spart drei Viertel der Anfragen und
    // war der eigentliche Grund fuer die Drosselung: sechs Anfragen bei
    // jeder Neuberechnung summieren sich auf einer Fahrt schnell zu Hunderten.
    // Die Auswahl holt man sich bewusst ueber „Andere Route“ (routenAuswahl).
    var nurHaupt = !!((fahrmodus || ausVerkehr) && varianten.length &&
                      !schleichErzwingen && !alternativenGewuenscht);
    alternativenGewuenscht = false;
    var bisher = varianten[variante] || null;      // worauf wir gerade fahren

    // Welcher Rechner? Siehe Erklaerung bei BROUTER_EIGEN. Scheitert der
    // erste, ruft sich route() mit `rechnerOhne` selbst noch einmal auf und
    // nimmt den naechsten; ist keiner mehr uebrig, rechnet der Notlauf.
    var km = 0;
    for (var pi = 1; pi < punkte.length; pi++) km += abstand(punkte[pi - 1], punkte[pi]) / 1000;
    var wollteAlternativen = !nurHaupt;
    var ohne = rechnerOhne || {};
    rechnerOhne = null;
    var jetzt = Date.now();
    var folge = (km <= EIGEN_WEIT ? ['eigen', 'fremd'] : ['fremd']).filter(function (r) {
      return !ohne[r] && jetzt >= (r === 'eigen' ? eigenPauseBis : brouterPauseBis);
    });
    if (!folge.length && nurHaupt && ausVerkehr) {
      // Kein Rechner da, der Staus umfahren kann: lieber auf der guten Route
      // bleiben als auf die des Notlaufs wechseln. Die naechste Pruefung
      // versucht es wieder.
      info('Umfahrung gerade nicht berechenbar – deine Strecke bleibt');
      stauSagen('Eine Umfahrung lässt sich gerade nicht berechnen.');
      return;
    }
    if (!folge.length) return osrmRoute(punkte, lauf);
    var eigen = folge[0] === 'eigen';
    // Weite Strecke (v59): BEIDE Rechner zugleich fragen, der erste gute Weg
    // gilt. Beide rechnen mit denselben Regeln - es geht nur darum, wer eher
    // fertig ist (der eigene braucht nach Frankfurt rund 15 s, brouter.de ist
    // schneller, aber oft ueberlastet). Lieber gruendlich als der Ersatzdienst.
    var beide = km > EIGEN_NAH && folge.length === 2;
    if (km > EIGEN_NAH) info('Weite Strecke · rechne gründlich, bis 30 s …');
    var fremdFrei = !ohne.fremd && jetzt >= brouterPauseBis && jetzt >= fremdLahmBis;
    var fremdProfilWeg = false;

    // Das hochgeladene Profil braucht nur brouter.de - erst holen, wenn es
    // wirklich gebraucht wird (der Upload kostet sonst einen Umlauf).
    var fremdProfil = null;
    function profilFremd() {
      if (!fremdProfil) fremdProfil = radfahrt ? Promise.resolve('trekking') : profilBesorgen(false);
      return fremdProfil;
    }
    function nochmal() {
      verkehrsAnlass = ausVerkehr;
      alternativenGewuenscht = wollteAlternativen;
      rechnerOhne = ohne;
      return route();
    }

    var kette = (eigen ? Promise.resolve(EIGEN_PROFIL) : profilFremd()).then(function (prof) {
      // Mehrere Kandidaten, damit am Ende wirklich drei *verschiedene* übrig
      // bleiben. BRouters Alternativen ähneln sich oft; die Anfrage ohne
      // Autobahn bringt fast immer eine echte Alternative.
      var kandidaten = [
        { zusatz: '&alternativeidx=0', marke: '' },
        { zusatz: '&alternativeidx=1', marke: '' },
        { zusatz: '&alternativeidx=2', marke: '' },
        { zusatz: '&alternativeidx=0&profile:avoid_motorways=1', marke: '' }
      ];
      // Beim Rad bringen BRouters Alternativen kaum Unterschied - sie rechnen
      // ja mit demselben Profil und weichen nur ein paar Strassen aus. Der
      // echte Unterschied steckt im Profil selbst: trekking bleibt auf
      // Asphalt, gravel nimmt befestigte Feldwege (oft deutlich direkter),
      // fastbike-lowtraffic meidet Verkehr. Drei Profile statt drei
      // Alternativen - gleiche Zahl Anfragen, drei wirklich andere Wege.
      if (radfahrt) {
        kandidaten = RAD_PROFILE.map(function (p) {
          return { zusatz: '&alternativeidx=0', marke: p.marke, profil: p.profil };
        });
        // Waehrend der Fahrt nur nachrechnen, was gerade gefahren wird -
        // sonst springt die Fuehrung bei jeder Neuberechnung aufs Standard-
        // profil zurueck und der eben gewaehlte Feldweg ist wieder weg.
        if (nurHaupt) {
          var wunsch = (variantenWunsch && variantenWunsch.marke) || '';
          var treffer = kandidaten.filter(function (k) { return k.marke === wunsch; });
          kandidaten = treffer.length ? treffer : kandidaten.slice(0, 1);
        }
      } else if (nurHaupt) {
        // Selbst gewaehlter Weg, und jetzt daneben: seine eigene Anfrage noch
        // einmal stellen, damit die Fuehrung auf ihn zurueckfindet statt auf
        // den, den er gerade nicht wollte
        var eigene = wunschFest && !ausVerkehr && bisher && bisher.zusatz;
        kandidaten = !eigene ? kandidaten.slice(0, 1)
          : [kandidaten[0], bisher.teuer ? { zusatz: eigene, marke: bisher.marke, teuer: bisher.teuer,
                                             nogos: (nogos ? nogos + '|' : '&nogos=') + bisher.teuer }
            : eigene === kandidaten[0].zusatz ? kandidaten[1] : { zusatz: eigene, marke: bisher.marke }];
      }
      if (!nurHaupt && !radfahrt && (stadtmodusGilt(punkte) || schleichErzwingen)) {
        kandidaten.push({
          zusatz: '&alternativeidx=0&profile:vmax=' + STADT_VMAX, marke: 'Schleichweg'
        });
        kandidaten.push({
          zusatz: '&alternativeidx=1&profile:vmax=' + STADT_VMAX, marke: 'Schleichweg'
        });
      }
      // Vergleichsweg: einfach durch den Stau. Ein Umweg wird nur genommen,
      // wenn er schneller ist als dieser Weg SAMT Stauminuten. BRouters
      // Kosten sind keine Minuten - darauf allein ist kein Verlass.
      if (ohneStau !== nogos) {
        kandidaten.push({ zusatz: '&alternativeidx=0', marke: '', nogos: ohneStau,
                          durch: true });
      }
      var wege = wegeFrage(), richtung = richtungFrage();
      // Jetzt festhalten: auswaehlen() setzt den Schleichweg-Wunsch zurueck
      kandidaten.forEach(function (k) { k.schleich = schleichErzwingen; });
      var zonenWeich = false;            // siehe nogosWeich()
      function hole(k, wo, ms, mild) {
        var eig = wo === 'eigen';
        return (eig ? Promise.resolve(EIGEN_PROFIL) : profilFremd()).then(function (p) {
          // Upload gescheitert = Ersatzprofil. Varianten damit passen nicht zum
          // Hauptweg vom eigenen Rechner (andere Wege-Regeln) - dann lieber keine.
          if (!eig && eigen && p === ERSATZPROFIL && !k.profil) return null;
          function frag() {
            var zonen = k.nogos != null ? k.nogos : nogos;
            return hol((eig ? BROUTER_EIGEN : BROUTER) + '?lonlats=' + ll +
                       '&profile=' + (k.profil || p) + '&format=geojson&timode=2' +
                       richtung + k.zusatz + (p === ERSATZPROFIL ? '' : kleinMalus(k, zonen)) +
                       wege + (zonenWeich ? nogosWeich(zonen) : zonen), ms);
          }
          var schonWeich = zonenWeich;
          return frag().then(function (r) {
            if (r.status !== 400 || schonWeich) return r;
            return r.clone().text().then(function (txt) {
              if (!/restricted area/i.test(txt)) return r;
              zonenWeich = true;
              return frag();
            });
          });
        })
          .then(function (r) {
            if (!r) return null;
            if (r.ok) return r.json();
            if (eig) {
              // 5xx = Dienst steht (Caddy meldet 502). 4xx = diese eine Strecke
              // geht nicht (keine Karte dafuer) - dafuer keine Pause.
              if (r.status >= 500 || r.status === 403) eigenPauseBis = Date.now() + EIGEN_PAUSE;
              return null;
            }
            // 403 ist BRouters eigene Drosselung ("Please, retry later!").
            // Sie haengt an der IP und loest sich von selbst wieder.
            if (r.status === 403) {
              brouterGrund = 'BRouter drosselt gerade';
              brouterPauseBis = Date.now() + BROUTER_PAUSE;
              return null;
            }
            brouterGrund = 'BRouter antwortet nicht';
            // 500 ohne Text = das hochgeladene Profil ist weggeraeumt.
            if (r.status === 500) { fremdProfilWeg = true; return null; }
            // 400 "operation killed by thread-priority-watchdog" = ueberlastet:
            // kurz aussetzen. Andere 400er betreffen nur diese eine Strecke.
            return r.text().then(function (txt) {
              if (/watchdog|busy|overload/i.test(txt)) brouterPauseBis = Date.now() + KURZPAUSE;
              return null;
            }, function () { return null; });
          })
          .then(function (g) { return g ? { geo: g, marke: k.marke, zusatz: k.zusatz, durch: k.durch, teuer: k.teuer } : null; })
          .catch(function () {
            // Zeit abgelaufen oder kein Netz. Nur beim Hauptweg aussetzen -
            // eine verspaetete Variante ist kein Grund, den Rechner zu meiden.
            if (k === kandidaten[0] && !mild) {
              if (eig) eigenPauseBis = Date.now() + KURZPAUSE;
              else { brouterGrund = 'BRouter antwortet nicht'; brouterPauseBis = Date.now() + KURZPAUSE; }
            }
            return null;
          });
      }

      // Erst NUR den Hauptweg holen. Antwortet der Rechner nicht, sind wir nach
      // einer Anfrage draussen statt nach sechs - genau die sechs Fehlschlaege
      // bei jeder Berechnung haben die Drosselung am Leben gehalten.
      // Die Alternativen kommen erst nach, wenn der Hauptweg da ist.
      var nah = km <= EIGEN_NAH;
      var hauptAnfrage;
      if (beide) {
        hauptAnfrage = new Promise(function (fertig) {
          var offen = 2, entschieden = false;
          function an(wo) {
            return function (h) {
              offen--;
              if (entschieden) return;
              if (h) { entschieden = true; eigen = wo === 'eigen'; fertig(h); }
              else if (!offen) fertig(null);
            };
          }
          hole(kandidaten[0], 'eigen', 38000, true).then(an('eigen'));
          hole(kandidaten[0], 'fremd', 30000, true).then(an('fremd'));
        });
      } else {
        hauptAnfrage = hole(kandidaten[0], eigen ? 'eigen' : 'fremd',
                            eigen ? (nah ? 12000 : 38000) : (nah ? 20000 : 30000));
      }
      var anfragen = hauptAnfrage.then(function (haupt) {
        if (!haupt) return [null];
        if (kandidaten.length === 1) return [haupt];
        var rest = kandidaten.slice(1);
        if (!eigen) {
          return Promise.all(rest.map(function (k) { return hole(k, 'fremd', 20000); }))
            .then(function (r) { return [haupt].concat(r); });
        }
        // Eigener Rechner, zwei Kerne: dort der Vergleichsweg und EINE Variante
        // (die gewuenschten Schleichwege zuerst), der Rest bei brouter.de mit
        // knapper Frist. Faellt brouter.de aus, dort zusaetzlich "ohne
        // Autobahn" - das ist fast immer die echte Alternative.
        var wahl = rest.filter(function (k) { return !k.durch; });
        var dort = (schleichErzwingen ?
                    wahl.filter(function (k) { return k.marke === 'Schleichweg'; }) : wahl).slice(0, 1);
        if (!dort.length) dort = wahl.slice(0, 1);
        if (!fremdFrei) {
          dort = dort.concat(wahl.filter(function (k) {
            return k.zusatz.indexOf('avoid_motorways') >= 0;
          }));
        }
        // Auf brouter.de wird NICHT gewartet (seit v57): Die Route steht, sobald
        // der eigene Rechner fertig ist, die Zusatz-Varianten werden unten
        // nachgetragen. Vorher blieb die fertige Route so lange unsichtbar, wie
        // das ueberlastete brouter.de brauchte (v54: 10 s, v56: 5 s).
        var spaeter = [];
        return Promise.all(rest.map(function (k) {
          if (k.durch) return hole(k, 'eigen', nah ? 15000 : 38000);
          if (!nah && !radfahrt) {
            // Weite Strecke: der eigene Rechner schafft nur den Hauptweg in
            // vertretbarer Zeit. EINE echte Alternative ("ohne Autobahn") darf
            // brouter.de nachliefern - sie wird unten nachgetragen.
            if (fremdFrei && k.zusatz.indexOf('avoid_motorways') >= 0) spaeter.push(hole(k, 'fremd', 20000));
            return null;
          }
          if (radfahrt || nurHaupt || dort.indexOf(k) >= 0) return hole(k, 'eigen', 15000);
          if (fremdFrei) spaeter.push(hole(k, 'fremd', 10000));
          return null;
        })).then(function (r) {
          var erg = [haupt].concat(r);
          if (spaeter.length) {
            erg.spaeter = Promise.all(spaeter).then(function (mehr) {
              // Gar nichts gekommen: fuenf Minuten nicht mehr anfragen
              if (!mehr.some(Boolean)) fremdLahmBis = Date.now() + EIGEN_PAUSE;
              return mehr;
            });
          }
          return erg;
        });
      });

      // Zurueckgeben, nicht nur anstossen: sonst ist die aeussere Kette schon
      // fertig, bevor hier ueberhaupt etwas passiert - und der .catch unten
      // haengt an einer Kette, in der der eigentliche Teil gar nicht liegt.
      return anfragen.then(function (ergebnisse) {
        if (lauf !== laeuft) return;               // eine neuere Anfrage läuft
        if (!ergebnisse.some(Boolean)) {
          // Profil bei brouter.de weggeraeumt? Einmal neu hochladen, dann
          // nochmal - nur einmal, und nur wenn es wirklich daran lag (bis v53
          // auch nach jeder Zeitueberschreitung: 20 s Warten fuer nichts).
          if ((!eigen || beide) && fremdProfilWeg && !radfahrt && !profilNeuVersucht &&
              (beide || prof !== ERSATZPROFIL)) {
            profilNeuVersucht = true;
            merken('profilid', '');
            return profilBesorgen(true).then(nochmal);
          }
          // Naechster Rechner. Ist keiner mehr uebrig, rechnet in route() der
          // Notlauf: der offene OSRM-Dienst der FOSSGIS. Keine Sperrzonen, kein
          // Schleichweg - aber Karte, Fuehrung und Ansagen bleiben am Leben.
          if (beide) ohne.eigen = ohne.fremd = true;
          else ohne[eigen ? 'eigen' : 'fremd'] = true;
          return nochmal();
        }
        profilNeuVersucht = false;

        var roh = [], durchWeg = null;
        ergebnisse.forEach(function (e) {
          var v = wegAus(e);
          if (!v) return;
          // Der Weg mitten durch den Stau ist der Massstab fuer "X min gespart".
          if (e.durch) durchWeg = v;
          roh.push(v);
        });
        if (!roh.length) {
          info(sperren.length ? 'Keine Route – Sperrzone zu gross?' : 'Keine Route gefunden');
          return;
        }

        // Erst messen, dann waehlen (v63): Wo steckt gerade wie viel Zeit?
        // Bis v62 kam der Verkehr 1,5 s NACH dem ersten Vorschlag dazu, und
        // nur fuer den Weg, auf dem man schon war. Bei einer blossen
        // Abweichung unterwegs zaehlt die Geschwindigkeit - dort holt
        // umgebungNachladen() die Messung nach.
        var erzwungen = schleichErzwingen;      // auswaehlen() setzt es zurueck
        return (roh.length > 1 || !nurHaupt || ausVerkehr ? wegeMessen(roh) : Promise.resolve(false))
          .then(function (da) {
            // Zweite Runde: Der beste Weg steckt fest. Alle gemessenen Staus
            // als teure Stellen mitgeben und aussen herum suchen lassen.
            if (!da || lauf !== laeuft || erzwungen || km > EIGEN_NAH ||
                (nurHaupt && !ausVerkehr) || Date.now() < eigenPauseBis) return;
            var bester = verschiedene(roh.slice())[0];
            if (stauVon(bester) < grenzMinuten(bester.min) || !stausMerken(roh)) return;
            if (!nurHaupt) info('Stau auf der Strecke – suche eine Umfahrung …');
            nogosRoh = nogoParameter();
            var zonen = nogoParameter(false, punkte);
            return Promise.all((nurHaupt ? [0] : [0, 1]).map(function (nr) {
              return wegHolen(punkte, { zusatz: '&alternativeidx=' + nr, marke: '' }, zonen, 8000);
            })).then(function (mehr) {
              mehr = mehr.filter(Boolean);
              return wegeMessen(mehr).then(function () {
                if (!durchWeg) durchWeg = bester;
                roh = roh.concat(mehr);
              });
            });
          })
          .then(function () { if (lauf === laeuft) return uebernehmen(); });

        function uebernehmen() {
          ersatzfahne(false);
          var luft = abstand(punkte[0], punkte[punkte.length - 1]) / 1000;
          var preis = kleinPreis(roh);
          // Auch wenn schon die erste Runde am Stau vorbeifuehrt: Massstab
          // fuer „gespart“ ist der Weg, den man sonst gefahren waere
          if (!durchWeg && !radfahrt && !erzwungen) {
            var normal = normalWeg(roh);
            if (stauVon(normal) >= 1.5) durchWeg = normal;
          }
          var liste = auswaehlen(verschiedene(roh), luft);
          gerechneteNogos = nogosRoh;
          // Selbst gewaehlten Weg wiederfinden: der ihm aehnlichste gewinnt,
          // solange er nicht unvernuenftig viel laenger dauert - gemessen auch
          // daran, welche Fahrzeit er beim Antippen in Kauf genommen hat
          if (nurHaupt && wunschFest && !ausVerkehr && bisher && liste.length > 1) {
            var vorn = rasterMenge(bisher.koord.slice(Math.max(0, lotIdx - 1))),
                knapp = Math.max(zeit(liste[0]) * 1.3, zeit(bisher) * 1.1 + 1);
            var nah2 = liste.filter(function (v) { return zeit(v) <= knapp; }).map(function (v) {
              return { v: v, deckt: ueberdeckung(vorn, rasterMenge(v.koord)) };
            }).sort(function (a, b) { return b.deckt - a.deckt; })[0];
            if (nah2 && nah2.deckt >= 0.5) liste = [nah2.v];
          }
          // Waehrend der Fahrt nur der beste Weg - der Vergleichsweg durch den
          // Stau war nur zum Abwaegen da.
          if (nurHaupt) liste = liste.slice(0, 1);
          if (nurHaupt && ausVerkehr) {
            var gewinn = umstiegsGewinn(bisher, liste[0], preis);
            if (gewinn === null) {
              // Bleiben. Nichts anfassen: keine neue Fuehrung, keine Ansage doppelt
              info(stauAufRoute() ? 'Umfahrung lohnt sich nicht – deine Strecke bleibt die schnellste'
                                  : 'Verkehr geprüft – deine Strecke bleibt');
              if (stauSatzMin >= 4) uhrEreignis('stau', { kennung: uhrFahrt + '-bleibt', text: 'Umfahrung lohnt sich nicht' });
              stauSagen('Die Strecke bleibt die schnellste.');
              stoerfahne();
              return;
            }
            var min = Math.round(gewinn);
            stauSagen(isFinite(gewinn) && min >= 1
              ? 'Neue Route, ' + (min === 1 ? 'eine Minute' : min + ' Minuten') + ' schneller.'
              : 'Neue Route.', true);
            // Was er selbst gewaehlt hatte, steckt jetzt im Stau - ab hier fuehrt
            // wieder die Automatik
            wunschFest = null; variantenWunsch = null;
          }
          varianten = liste;
          vergleichsweg = durchWeg;
          if (varianten.length > 1) auswahlBis = Date.now() + 25000;

          // Zur zuletzt selbst gewaehlten Art zurueckfinden: erst gleiche Marke
          // (Schleichweg bleibt Schleichweg), sonst aehnliche Laenge.
          variante = 0;
          if (variantenWunsch && varianten.length > 1) {
            var treffer = -1;
            varianten.forEach(function (v, i) {
              if (treffer < 0 && (v.marke || '') === variantenWunsch.marke) treffer = i;
            });
            if (treffer < 0) {
              var beste = Infinity;
              varianten.forEach(function (v, i) {
                var d = Math.abs(v.km - variantenWunsch.km);
                if (d < beste) { beste = d; treffer = i; }
              });
            }
            if (treffer >= 0) variante = treffer;
          }
          variantenWaehlen(variante);
          // Gleich zu Beginn um einen Stau herumgefuehrt: einmal sagen, warum es
          // nicht die gewohnte Strecke ist
          var gewaehlter = varianten[variante];
          if (!nurHaupt && !erzwungen && durchWeg && durchWeg !== gewaehlter && sprache &&
              stauVon(durchWeg) - stauVon(gewaehlter) >= 1.5) {
            sagen('Stau auf der Hauptstrecke, ich fahre außen herum.');
          }
          if (ausVerkehr && sperren.some(istAuto)) {
            uhrEreignis('umfahrung', { kennung: uhrFahrt + '-umfahrung',
                                       text: 'Umfahrung' + gespartText() });
          }
          // Kennungen und Blitzer fuer den Weg, der wirklich gefahren wird
          umgebungNachladen(varianten[variante]);
          stoerfahne();
          if (routeSatz) { info(routeSatz); routeSatz = ''; }
          ausweichPruefen(!ergebnisse.spaeter);
          if (lauf !== laeuft) return;           // Umfahrung verworfen, es rechnet schon neu

          // Zusatz-Varianten von brouter.de nachtragen. Der gewaehlte Weg bleibt
          // derselbe (kein neues Zeichnen der Fuehrung, keine Ansage) - es kommen
          // nur Vorschlaege dazu. Passt der gewaehlte Weg nicht mehr unter die
          // besten drei, bleibt alles, wie es ist.
          if (ergebnisse.spaeter) ergebnisse.spaeter.then(function (mehr) {
            if (lauf !== laeuft || nurHaupt) return;
            var gewaehlt = varianten[variante];
            if (!gewaehlt) return;
            var dazu = [];
            mehr.forEach(function (e) {
              var v = wegAus(e);
              if (!v) return;
              v.raster = rasterMenge(v.koord);
              var doppelt = varianten.concat(dazu).some(function (r) {
                return ueberdeckung(v.raster, r.raster || (r.raster = rasterMenge(r.koord))) > 0.9;
              });
              if (!doppelt) dazu.push(v);
            });
            if (dazu.length) return wegeMessen(dazu).then(function () { return dazu; });
          }).then(function (dazu) {
            var gewaehlt = varianten[variante];
            if (!dazu || lauf !== laeuft || !gewaehlt) return;
            schleichErzwingen = erzwungen;
            var neu = auswaehlen(verschiedene(varianten.concat(dazu)), luft);
            var wo = neu.indexOf(gewaehlt);
            var gleich = neu.length === varianten.length &&
                         neu.every(function (v) { return varianten.indexOf(v) >= 0; });
            if (wo < 0 || gleich) return;
            var vorher = varianten.length;
            varianten = neu;
            variante = wo;
            if (vorher < 2 && varianten.length > 1) auswahlBis = Date.now() + 25000;
            routenZeichnen();
            variantenZeigen();
          }).catch(function () {}).then(function () {
            if (lauf === laeuft) ausweichPruefen(true);
          });
        }
      });
    });
    // Ohne diesen Fang klebt die Statuszeile bei einem Fehler irgendwo in der
    // Kette fuer immer auf "Berechne Route ...".
    if (kette && kette.catch) kette.catch(function () {
      if (lauf !== laeuft) return;
      stauSagen('');
      info('Route konnte nicht berechnet werden – nochmal versuchen');
    });
  }

  // Drei Vorschläge auswählen. Nach Fahrzeit sortiert, aber der Schleichweg
  // wird nicht verdrängt: er ist auf dem Papier immer langsamer (er meidet ja
  // die schnellen Strassen) und wäre sonst nie dabei - obwohl er im Stau
  // genau der Vorschlag ist, um den es geht.
  // Unsinnige Vorschlaege aussortieren. Ein Umweg, der dreimal so lange
  // dauert, ist kein Vorschlag - er ist ein Rechenfehler. Und eine Route, die
  // ein Vielfaches der Luftlinie faehrt, hat meist eine Schleife drin.
  function plausibel(liste, luftlinieKm) {
    if (!liste.length) return liste;
    var beste = liste[0];
    liste.forEach(function (v) { if (zeit(v) < zeit(beste)) beste = v; });
    // Die schnellste Route bleibt immer drin, auch wenn sie selbst eine
    // Schleife enthaelt - ohne Route waere die App unbrauchbar.
    var raus = liste.filter(function (v) {
      if (v === beste) return true;
      if (hatSchleife(v.koord)) return false;                 // dreht eine Runde
      // Der Schleichweg darf laenger dauern - er wird ja gerade gewaehlt,
      // WEIL die schnelle Strecke steht. Sein eigener Deckel steckt in
      // auswaehlen(). Unsinnig weit darf er trotzdem nicht sein.
      if (v.marke !== 'Schleichweg' && zeit(v) > zeit(beste) * 1.8) return false;
      if (v.km > beste.km * 2.2) return false;                // absurd weit
      if (luftlinieKm > 0.5 && v.km > luftlinieKm * 4) return false;
      return true;
    });
    return raus.length ? raus : [beste];
  }

  // Schleifenerkennung: kommt die Route auf ein Feld zurueck, das sie viel
  // frueher schon befahren hat, dreht sie eine Runde.
  function hatSchleife(koord) {
    if (koord.length < 40) return false;
    var gesehen = {}, abstandNoetig = Math.floor(koord.length * 0.25);
    for (var i = 0; i < koord.length; i++) {
      var k = Math.round(koord[i][0] * 2200) + '/' + Math.round(koord[i][1] * 3300);
      if (gesehen[k] !== undefined && i - gesehen[k] > abstandNoetig) return true;
      if (gesehen[k] === undefined) gesehen[k] = i;
    }
    return false;
  }

  function auswaehlen(liste, luftlinieKm) {
    liste = plausibel(liste, luftlinieKm);
    var schnellste = liste[0] ? zeit(liste[0]) : 0;
    var grenze = schleichErzwingen ? 2.5 : 1.6;
    schleichErzwingen = false;
    // Einen Schleichweg, der fast doppelt so lange dauert, will niemand -
    // das passiert auf Strecken mit viel Schnellstrasse, wo das gedeckelte
    // Rechentempo die ganze Route ausbremst statt nur den Stau zu umgehen.
    liste = liste.filter(function (v) {
      return v.marke !== 'Schleichweg' || !schnellste || zeit(v) <= schnellste * grenze;
    });
    var raus = liste.slice(0, 3);
    if (raus.some(function (v) { return v.marke; })) return raus;
    var schleich = liste.find(function (v) { return v.marke; });
    if (schleich) raus[Math.min(2, raus.length)] = schleich;
    return raus.filter(Boolean);
  }

  // Stadtmodus lohnt nur auf kurzen Strecken. Massstab ist die Luftlinie
  // ueber alle Punkte - die steht schon vor der ersten Anfrage fest.
  function stadtmodusGilt(punkte) {
    if (stadtmodus === 'aus') return false;
    if (stadtmodus === 'an') return true;
    var weit = 0;
    for (var i = 1; i < punkte.length; i++) weit += abstand(punkte[i - 1], punkte[i]);
    return weit < STADT_BIS_KM * 1000;
  }

  /* ------------------------------------------------------- Notlauf: OSRM */
  var OSRM = 'https://routing.openstreetmap.de/routed-car/route/v1/driving/';
  var OSRM_RAD = 'https://routing.openstreetmap.de/routed-bike/route/v1/driving/';
  var OSRM_WINKEL = { 'uturn': 180, 'sharp right': 135, 'right': 90, 'slight right': 45,
                      'straight': 0, 'slight left': -45, 'left': -90, 'sharp left': -135 };

  // OSRM kennt keine Sperrzonen. Umfahren geht trotzdem: einen Zwischenpunkt
  // seitlich neben den Stau setzen, dann MUSS die Route dort vorbei. Die
  // Seite wird danach geprueft - fuehrt der Weg immer noch mitten durch die
  // Sperre, wird die andere Seite versucht.
  function umweggPunkt(sperre, seite) {
    var idx = 0, best = Infinity;
    for (var i = 0; i < routePunkte.length; i++) {
      var d = abstand(sperre.ort, routePunkte[i]);
      if (d < best) { best = d; idx = i; }
    }
    var a = routePunkte[Math.max(0, idx - 3)];
    var b = routePunkte[Math.min(routePunkte.length - 1, idx + 3)];
    var kurs = window.Verkehr.peilung(a, b);
    var quer = (kurs + seite * 90) * Math.PI / 180;
    var weit = sperre.radius * 3.5;
    var t = Math.PI / 180;
    return [sperre.ort[0] + weit * Math.cos(quer) / 110540,
            sperre.ort[1] + weit * Math.sin(quer) / (111320 * Math.cos(sperre.ort[0] * t))];
  }

  function trifftSperre(koord) {
    return sperren.some(function (sp) {
      return koord.some(function (p) { return abstand(p, sp.ort) < sp.radius * 0.8; });
    });
  }

  // Seitlich versetzter Punkt neben einem Ort auf der Route - Grundlage
  // sowohl fuer Stau-Umfahrung als auch fuer echte Alternativvorschlaege.
  function seitwaerts(ort, seite, weit) {
    var idx = 0, best = Infinity;
    for (var i = 0; i < routePunkte.length; i++) {
      var d = abstand(ort, routePunkte[i]);
      if (d < best) { best = d; idx = i; }
    }
    var a = routePunkte[Math.max(0, idx - 3)];
    var b = routePunkte[Math.min(routePunkte.length - 1, idx + 3)];
    var quer = (window.Verkehr.peilung(a, b) + seite * 90) * Math.PI / 180;
    var t = Math.PI / 180;
    return [ort[0] + weit * Math.cos(quer) / 110540,
            ort[1] + weit * Math.sin(quer) / (111320 * Math.cos(ort[0] * t))];
  }

  function osrmEinzel(punkte) {
    var koords = punkte.map(function (p) { return p[1] + ',' + p[0]; }).join(';');
    return hol((modus === 'rad' ? OSRM_RAD : OSRM) + koords +
               '?overview=full&geometries=geojson&steps=true', 20000)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return (d && d.routes && d.routes[0]) || null; })
      .catch(function () { return null; });
  }

  function osrmRoute(punkte, lauf) {
    // Der Ersatzdienst rechnet keinen Weg durch den Stau mit - also auch
    // keine gesparten Minuten behaupten.
    vergleichsweg = null;
    // OSRM kennt keine Sperrzonen und liefert praktisch nie Alternativen.
    // Beides laesst sich mit Zwischenpunkten nachbauen: ein Punkt seitlich
    // neben dem Stau erzwingt die Umfahrung, Punkte seitlich der Streckenmitte
    // erzeugen echte Alternativvorschlaege.
    var anfragen = [{ punkte: punkte, marke: '' }];

    var dickste = null;
    if (routePunkte.length) {
      sperren.forEach(function (sp) { if (!dickste || sp.minuten > dickste.minuten) dickste = sp; });
    }
    if (dickste) {
      anfragen = [1, -1].map(function (seite) {
        return { punkte: [punkte[0], seitwaerts(dickste.ort, seite, dickste.radius * 3.5)]
                            .concat(punkte.slice(1)), marke: '' };
      });
    }
    // KEINE kuenstlichen Alternativen mehr ueber seitliche Punkte: OSRM haengt
    // so einen Punkt an die naechstgelegene Strasse - oft ein Feldweg oder die
    // falsche Flussseite. Das ergab Schleifen und Vorschlaege mit 108 statt
    // 11 Minuten. Lieber ein ehrlicher Vorschlag als drei unsinnige.

    return Promise.all(anfragen.map(function (a) { return osrmEinzel(a.punkte); }))
      .then(function (rohe) {
        if (lauf !== laeuft) return;
        var gut = rohe.filter(Boolean);
        if (!gut.length) { info('Routendienst nicht erreichbar – später nochmal'); return; }

        var roh = gut.map(function (rt) {
          return {
            koord: rt.geometry.coordinates.map(function (c) { return [c[1], c[0]]; }),
            hinweise: [],
            osrmSteps: rt.legs.reduce(function (a, l) { return a.concat(l.steps || []); }, []),
            km: rt.distance / 1000,
            min: rt.duration / 60,
            messages: null,
            art: { wohn: 0, anlieger: 0, gesamt: 0 },
            marke: ''
          };
        });
        // Bei Stau: die Variante bevorzugen, die wirklich aussen herum geht
        if (dickste) {
          roh = roh.filter(function (v) {
            return !v.koord.some(function (p) { return abstand(p, dickste.ort) < dickste.radius * 0.8; });
          }).concat(roh).slice(0, 3);
        }
        var luft = abstand(punkte[0], punkte[punkte.length - 1]) / 1000;
        varianten = plausibel(verschiedene(roh), luft).slice(0, 3);
        if (!varianten.length) varianten = roh.slice(0, 1);
        if (varianten.length > 1) auswahlBis = Date.now() + 25000;
        variante = 0;
        gerechneteNogos = nogoParameter();
        variantenWaehlen(0);
        ersatzfahne(true, brouterGrund);
        umgebungNachladen(varianten[variante]);
      })
      .catch(function () { info('Routendienst nicht erreichbar'); });
  }

  function osrmHinweise(v) {
    var ab = 0;
    return v.osrmSteps.map(function (st) {
      var man = st.maneuver || {};
      if (man.type === 'depart' || man.type === 'arrive') return null;
      var ort = [man.location[1], man.location[0]];
      // Platz auf der Strecke - die Schritte kommen der Reihe nach, also
      // nur vorwaerts suchen (sonst landet ein Hinweis bei einer Schleife
      // auf dem falschen Durchgang)
      var idx = punktAb(v.koord, ort, ab); ab = idx;
      if (man.type === 'roundabout' || man.type === 'rotary') {
        return { ort: ort, idx: idx, winkel: 0, kreis: true,
                 text: 'im Kreisverkehr die ' + (ZAHLWORT[man.exit] || (man.exit || 1) + '.') + ' Ausfahrt' };
      }
      var w = OSRM_WINKEL[man.modifier];
      var seite = /left/.test(man.modifier || '') ? 'links' : /right/.test(man.modifier || '') ? 'rechts' : '';
      // Ausfahrten und Gabelungen sind flach - "leicht rechts" oder gar
      // nichts waere dort falsch. Wie bei BRouter: "rechts halten – Ausfahrt".
      if ((man.type === 'off ramp' || man.type === 'fork') && seite && Math.abs(w || 0) <= 45) {
        return { ort: ort, idx: idx, kreis: false,
                 winkel: (seite === 'links' ? -1 : 1) * Math.max(Math.abs(w || 0), 20),
                 text: seite + ' halten' + (man.type === 'off ramp' ? ' – Ausfahrt' : '') };
      }
      if (w === undefined || w === 0) return null;
      return { ort: ort, idx: idx, winkel: w, kreis: false, text: winkelText(w) };
    }).filter(Boolean);
  }
  // Index des Routenpunkts zu einem Ort, gesucht ab einem Startindex
  function punktAb(koord, ort, ab) {
    var best = ab, bd = Infinity;
    for (var i = ab; i < koord.length; i++) {
      var d = abstand(ort, koord[i]);
      if (d < bd) { bd = d; best = i; }
      if (d < 3) break;                   // genau getroffen
    }
    return best;
  }

  /* Aussortieren, was praktisch dieselbe Strecke ist. Ein Vergleich über
   * km und Minuten reicht dafür nicht - zwei Wege können gleich lang sein und
   * trotzdem völlig anders verlaufen. Deshalb über die tatsächliche
   * Überdeckung: wer sich zu über 90 % mit einer schon vorhandenen Variante
   * deckt, fliegt raus.
   *
   * 90 und nicht 80: gemessen an Tübingen -> Reutlingen liegen BRouters
   * Alternativen bei 83 %, 82 % und 99 % Überdeckung. Nur die 99er ist
   * wirklich dieselbe Strecke - bei 80 % wären auch die beiden echten
   * Alternativen verschwunden, und es blieb nur ein Vorschlag übrig. */
  function verschiedene(liste) {
    // Nach Fahrzeit samt Stau plus Zuschlag fuer kleine Strassen - siehe wahlWert()
    var preis = kleinPreis(liste);
    liste.sort(function (a, b) { return wahlWert(a, preis) - wahlWert(b, preis); });
    var raus = [];
    liste.forEach(function (v) {
      v.raster = rasterMenge(v.koord);
      var doppelt = raus.some(function (r) { return ueberdeckung(v.raster, r.raster) > 0.9; });
      if (!doppelt) raus.push(v);
    });
    return raus;
  }
  // Route auf ein grobes Gitter (~150 m) abbilden - macht den Vergleich
  // unempfindlich gegen kleine Abweichungen der Stützpunkte.
  function rasterMenge(koord) {
    var m = {};
    koord.forEach(function (p) {
      m[Math.round(p[0] * 740) + '/' + Math.round(p[1] * 1100)] = true;
    });
    return m;
  }
  function ueberdeckung(a, b) {
    var ka = Object.keys(a), treffer = 0;
    ka.forEach(function (k) { if (b[k]) treffer++; });
    return treffer / Math.max(ka.length, 1);
  }

  /* Wertet BRouters `messages` aus: dort steht je Abschnitt Länge und die
   * OSM-Merkmale. Daraus der Wohnstrassen- und Anlieger-Anteil - die Angaben,
   * ohne die man eine aggressive Umfahrung nicht beurteilen kann. */
  function streckenArt(messages) {
    var art = { wohn: 0, anlieger: 0, gesamt: 0, tempo: 0 };
    if (!messages || messages.length < 2) return art;
    var kopf = messages[0];
    var iD = kopf.indexOf('Distance'), iT = kopf.indexOf('WayTags');
    if (iD < 0 || iT < 0) return art;
    for (var i = 1; i < messages.length; i++) {
      var d = parseInt(messages[i][iD], 10) || 0;
      art.gesamt += d;
      var tags = {};
      String(messages[i][iT] || '').split(' ').forEach(function (p) {
        var j = p.indexOf('=');
        if (j > 0) tags[p.slice(0, j)] = p.slice(j + 1);
      });
      var hw = tags.highway || '';
      if (hw === 'residential' || hw === 'living_street' || hw === 'service' ||
          hw === 'unclassified' || hw === 'track' || hw === 'road') art.wohn += d;
      if (tags.access === 'destination' || tags.motor_vehicle === 'destination' ||
          tags.motorcar === 'destination' || tags.vehicle === 'destination') art.anlieger += d;
    }
    return art;
  }

  function dauerVon(v) { return Math.round(v.min + stauVon(v)); }
  function variantenZeigen() {
    var leiste = $('varianten'), liste = angebot ? angebot.liste : varianten;
    if (liste.length < 2) { leiste.hidden = true; leiste.innerHTML = ''; return; }
    leiste.hidden = false;
    leiste.innerHTML = '';
    // Verglichen wird, was auf den Kacheln steht: ganze Minuten
    var schnellste = liste.reduce(function (a, c) { return dauerVon(c) < dauerVon(a) ? c : a; });
    var kuerzeste = liste.reduce(function (a, c) { return c.km < a.km ? c : a; });
    liste.forEach(function (v, i) {
      var b = document.createElement('button');
      // Steht vorn nicht der schnellste, dann weil er weniger durch
      // Wohngebiete fuehrt (wahlWert) - das heisst hier „empfohlen“
      var etikett = v.jetzt ? 'deine Route' : v.marke ? v.marke
                  : v === schnellste ? 'schnell' : !i && !angebot ? 'empfohlen'
                  : v === kuerzeste ? 'kurz' : 'Alternative';
      // Immer eine Zusatzzeile - sonst sind die Kacheln verschieden hoch und
      // die dritte wirkt unfertig
      var zusatz = '<span class="klein">' + (modus === 'rad'
        ? (v.auf || 0) + ' m bergauf'
        : (v.art.wohn / 1000).toFixed(1).replace('.', ',') + ' km Nebenstr.') + '</span>';
      // Fahrzeit samt Stau auf diesem Weg - sonst wirkt der Weg mitten durch
      // den Stau auf der Kachel schneller als die Umfahrung
      var dauer = dauerVon(v);
      // Die Dauer gross - danach entscheidet man; Ankunft und Laenge darunter
      b.innerHTML = '<b>' + (etikett || 'Weg') + '</b>' +
                    '<span class="v-dauer">' + dauer + '<small> min</small></span>' +
                    '<span class="v-an">an ' + uhrzeit(dauer) + ' · ' +
                    v.km.toFixed(1).replace('.', ',') + ' km</span>' + zusatz;
      if (angebot ? v.jetzt : i === variante) b.className = 'gewaehlt';
      else if (angebot) { b.style.borderColor = WAHL_FARBEN[i]; b.firstChild.style.color = WAHL_FARBEN[i]; }
      b.onclick = angebot ? function () { angebotNehmen(v); } : function () {
        variantenWunsch = { marke: v.marke || '', km: v.km };
        wunschFest = { stau: stauVon(v, 0, true) };
        // Gewaehlt ist gewaehlt: beim Fahren verschwinden die anderen bald
        auswahlBis = Date.now() + 8000;
        variantenWaehlen(i);
        // Andere Strecke, andere Autobahnen: Kennungen neu ermitteln, sonst
        // kaemen die Staumeldungen weiter von der alten Strecke
        umgebungNachladen(v);
      };
      leiste.appendChild(b);
    });
  }

  /* ------------------------------------------- „Andere Route“ unterwegs */
  // Jederzeit neu waehlen (v63, Florian 30.12.2026: „auch mittendrin mal, wenn
  // ich doch nochmal anders fahren möchte“): bis zu drei wirklich verschiedene
  // Wege vom jetzigen Standort in Fahrtrichtung, je mit Fahrzeit samt
  // gemessenem Stau. Gefuehrt wird weiter auf der alten Route - mit eigenem
  // Zaehler (angebotLauf), damit die Suche keine Neuberechnung verdraengt.
  // Erst ein Tipp auf eine Kachel wechselt. Gibt es keine drei sinnvollen
  // Wege, stehen weniger da.
  var ANGEBOT_ZEIT = 45000;
  // Was von der laufenden Route noch vor uns liegt, als Vorschlag
  function restWeg() {
    var v = varianten[variante], pos = lotAufStrecke(standort);
    if (!v || !pos || pos.d > 150) return null;
    var ganz = kumWeg[kumWeg.length - 1] || 1, teil = 1 - pos.s / ganz;
    return { jetzt: true, marke: '', koord: [standort].concat(v.koord.slice(pos.idx)),
             km: (ganz - pos.s) / 1000, min: restMinuten(v, pos.s),
             art: { wohn: kleinRest(v, pos.s) * 1000 }, auf: Math.round((v.auf || 0) * teil) };
  }
  // Teure Kreise auf den mittleren 60 % eines Weges, je eine halbe Minute -
  // Anfang und Ende bleiben frei, dort gibt es oft nur die eine Strasse
  function mitteVerteuert(v) {
    var k = v.koord, ganz = 0, s = 0, raus = [], i;
    for (i = 1; i < k.length; i++) ganz += abstand(k[i - 1], k[i]);
    if (ganz < 1500) return '';
    var schritt = Math.max(400, ganz * 0.6 / 40), naechster = ganz * 0.2;
    var gewicht = Math.round(0.5 * MINUTE_KOSTEN / (2 * 150 * ANRECHNUNG));
    for (i = 1; i < k.length && naechster <= ganz * 0.8; i++) {
      var d = abstand(k[i - 1], k[i]);
      while (d && naechster <= s + d && naechster <= ganz * 0.8) {
        var t = (naechster - s) / d;
        raus.push((k[i - 1][1] + (k[i][1] - k[i - 1][1]) * t).toFixed(6) + ',' +
                  (k[i - 1][0] + (k[i][0] - k[i - 1][0]) * t).toFixed(6) + ',150,' + gewicht);
        naechster += schritt;
      }
      s += d;
    }
    return raus.join('|');
  }
  function routenAuswahl() {
    if (angebot) { angebotZu(); info('Deine Route bleibt'); return; }
    if (!ziel || !standort || !routePunkte.length || angekommen) return;
    var rest = restWeg();
    if (!rest) { info('Gerade abseits der Route – gleich noch einmal'); return; }
    var lauf = ++angebotLauf, punkte = wegpunkte(), luft = 0;
    for (var i = 1; i < punkte.length; i++) luft += abstand(punkte[i - 1], punkte[i]) / 1000;
    if (luft > EIGEN_WEIT || Date.now() < eigenPauseBis) { info('Andere Wege sind gerade nicht abrufbar'); return; }
    routenKnopf('Suche …');
    info('Suche andere Wege …');
    var fragen = modus === 'rad'
      ? RAD_PROFILE.map(function (p) { return { zusatz: '&alternativeidx=0', marke: p.marke, profil: p.profil }; })
      : ['&alternativeidx=0', '&alternativeidx=1', '&alternativeidx=2', '&alternativeidx=0&profile:avoid_motorways=1']
          .map(function (z) { return { zusatz: z, marke: '' }; });
    // Weit weg kostet jede Anfrage den kleinen Server Sekunden
    if (luft > 40) fragen.splice(modus === 'rad' ? 1 : 2, modus === 'rad' ? 9 : 1);
    if (modus !== 'rad' && stadtmodusGilt(punkte)) {
      fragen.push({ zusatz: '&alternativeidx=0&profile:vmax=' + STADT_VMAX, marke: 'Schleichweg' });
    }
    var zonen = nogoParameter(false, punkte);
    // Hoechstens zwei, die sich von der laufenden Route und voneinander
    // wirklich unterscheiden und nicht unvernuenftig laenger dauern
    function sinnvolle(neue) {
      var bisher = rasterMenge(rest.koord), jetzt = zeit(rest);
      var andere = verschiedene(neue.filter(function (v) {
        return ueberdeckung(rasterMenge(v.koord), bisher) <= 0.9;
      }));
      return (andere.length ? plausibel(andere, luft) : []).filter(function (v) {
        return zeit(v) <= Math.min(jetzt * 1.6 + 2, jetzt + 20);
      }).slice(0, 2);
    }
    // Neben einer Schnellstrasse liefert BRouter sechsmal denselben Weg
    // (Tuebingen-Reutlingen ueber die B28, gemessen 30.12.2026). Dann das
    // Mittelstueck der schon bekannten Wege verteuern und noch einmal fragen.
    function nachsuchen(neue, oft) {
      var da = sinnvolle(neue);
      if (da.length > 1 || !oft || lauf !== angebotLauf || Date.now() < eigenPauseBis) return neue;
      var teuer = [rest].concat(da).map(mitteVerteuert).filter(Boolean).join('|');
      if (!teuer) return neue;
      return wegHolen(punkte, { zusatz: '&alternativeidx=0', marke: '' },
                      (zonen ? zonen + '|' : '&nogos=') + teuer, luft > EIGEN_NAH ? 35000 : 12000)
        .then(function (v) {
          if (!v) return neue;
          v.teuer = teuer;                // damit er nach einem Abstecher wiederzufinden ist
          return wegeMessen([v]).then(function () { return nachsuchen(neue.concat(v), oft - 1); });
        });
    }
    Promise.all(fragen.map(function (k) { return wegHolen(punkte, k, zonen, luft > EIGEN_NAH ? 35000 : 12000); }))
      .then(function (neue) {
        neue = neue.filter(Boolean);
        return wegeMessen([rest].concat(neue)).then(function () { return neue; });
      })
      .then(function (neue) { return modus === 'rad' ? neue : nachsuchen(neue, 2); })
      .then(function (neue) {
        if (lauf !== angebotLauf || !ziel || angekommen) return;
        routenKnopf('');
        var andere = sinnvolle(neue);
        if (!andere.length) { info('Kein sinnvoller anderer Weg – deine Route bleibt'); return; }
        angebot = { liste: [rest].concat(andere), bis: Date.now() + ANGEBOT_ZEIT, folgte: folgen };
        folgenSetzen(false);
        routenKnopf('Zurück');
        info('Weg antippen – sonst bleibt deine Route');
        variantenZeigen();
        routenZeichnen();
        naviModusPruefen();
        angebotAnsehen();
      })
      .catch(function (e) {
        if (window.console) console.error(e);
        if (lauf !== angebotLauf) return;
        routenKnopf('');
        info('Andere Wege sind gerade nicht abrufbar');
      });
  }
  // Alle Wege ins freie Stueck Karte zwischen Banner und Tafel ruecken
  function angebotAnsehen() {
    var b = new maplibregl.LngLatBounds();
    angebot.liste.forEach(function (v) { v.koord.forEach(function (p) { b.extend(m(p)); }); });
    var hoch = window.innerHeight, oben = $('banner').hidden ? 0 : $('banner').getBoundingClientRect().bottom;
    var unten = hoch - $('tafel').getBoundingClientRect().top;
    var frei = hoch - oben - unten;
    karte.fitBounds(b, { bearing: 0, pitch: 0, duration: 700, padding: frei < 160 ? 20
      : { top: oben + 24, bottom: unten + 24, left: 36, right: 76 } });
  }
  function angebotZu() {
    angebotLauf++;                        // eine laufende Suche gilt nicht mehr
    routenKnopf('');
    if (!angebot) return;
    var folgte = angebot.folgte;
    angebot = null;
    variantenZeigen();
    routenZeichnen();
    naviModusPruefen();
    if (folgte) folgenSetzen(true);
  }
  function angebotNehmen(v) {
    angebotZu();
    if (v.jetzt) {
      // Ausdruecklich behalten zaehlt wie gewaehlt
      wunschFest = { stau: stauVon(v, 0, true) };
      info('Deine Route bleibt');
      return;
    }
    laeuft++;                             // eine laufende Neuberechnung ist ueberholt
    clearTimeout(bremsTimer); bremsTimer = null;
    varianten = [v];
    vergleichsweg = null;
    auswahlBis = 0;
    variantenWunsch = { marke: v.marke || '', km: v.km };
    wunschFest = { stau: stauVon(v, 0, true) };
    variantenWaehlen(0);
    naviModusPruefen();
    umgebungNachladen(v);
    // Waehrend der Auswahl weitergefahren und schon daneben: vom jetzigen
    // Ort aus neu, moeglichst auf denselben Weg
    if (standort && abstandZurRoute(standort) > 70) { letzteNeu = Date.now(); route(); }
  }
  function routenKnopf(text) {
    var k = $('k-routen');
    k.innerHTML = text || 'Andere<br>Route';
    k.classList.toggle('zurueck', !!text);
  }

  // Sobald die Fahrt mit dem gewaehlten Weg laeuft, verschwinden die anderen
  // Vorschlaege (Linien und Kacheln) - vorher blieben alle drei bis zum Ziel
  // stehen. Nach einer Neuberechnung mit Auswahl (Stau!, Übersicht) duerfen
  // sie fuer auswahlBis wieder erscheinen. In der Übersicht (Folgen aus)
  // bleibt alles stehen, dort wird ja gerade verglichen.
  function alternativenRaeumen() {
    if (angebot || varianten.length < 2 || !fahrmodus || tempoKmh < 12 || Date.now() < auswahlBis) return;
    varianten = [varianten[variante]];
    variante = 0;
    routenZeichnen();
    variantenZeigen();
  }

  function variantenWaehlen(i) {
    variante = i;
    var v = varianten[i];
    if (!v) return;
    uhrNeueStrecke();

    routenZeichnen();

    routePunkte = v.koord;
    kumWeg = kumVon(v);
    abschnitte = strassenArten(v);
    strassenLauf = null;                  // Namen kommen mit spurenAnheften
    limitAktuell = null; limitGesagt = null;
    abseitsZaehler = 0;
    lotIdx = -1;                          // neue Strecke, Fortschritt neu suchen
    // Schon Angesagtes nicht wiederholen: die neuen Hinweise erben die
    // "gesagt"-Marken der alten, wenn sie am selben Ort liegen. Ohne das
    // wiederholt jede Neuberechnung die gerade laufende Ansage ("in 20 Metern
    // links abbiegen"), weil die Marken sonst komplett geleert werden.
    var alteHinweise = hinweise, altesGesagt = gesagt;
    gesagt = {};
    // Blitzer haengen am Ort, nicht an der Route: schon gewarnt bleibt gewarnt
    Object.keys(altesGesagt).forEach(function (k) { if (k.indexOf('blitz') === 0) gesagt[k] = altesGesagt[k]; });
    hinweise = hinweiseBauen(v);
    // Wo auf der Strecke liegt jeder Hinweis (Meter ab Start)? Daran misst
    // der Banner den Weg bis zur Abbiegung - nicht an der Luftlinie.
    hinweise.forEach(function (h) {
      h.s = h.idx != null ? kumWeg[Math.min(h.idx, kumWeg.length - 1)] : null;
    });
    hinweise.forEach(function (h, i) {
      for (var j = 0; j < alteHinweise.length; j++) {
        if (abstand(h.ort, alteHinweise[j].ort) < 30) {
          ['ton', 'jetzt', 'weg'].forEach(function (art) {
            if (altesGesagt[art + j]) gesagt[art + i] = true;
          });
          break;
        }
      }
    });
    if (modus === 'auto') spurenAnheften(standort && ziel ? wegpunkte() : [v.koord[0], v.koord[v.koord.length - 1]]);

    variantenZeigen();
    var zusatz = '';
    if (v.art.wohn > 400) zusatz += ' · ' + (v.art.wohn / 1000).toFixed(1).replace('.', ',') + ' km kleine Straßen';
    if (v.art.anlieger > 100) zusatz += ' · ' + (v.art.anlieger / 1000).toFixed(1).replace('.', ',') + ' km Anlieger';
    var stau = stauAufRoute();
    var dauer = dauerVon(v);
    // Ankunft zuerst: neben den Knoepfen ist hochkant nur fuer zwei kurze Zeilen Platz
    info('an ' + uhrzeit(dauer) + ' · ' + dauer + ' min' + (stau ? ' (+' + stau + ' Stau)' : '') +
         ' · ' + v.km.toFixed(1).replace('.', ',') + ' km' + zusatz +
         ' → ' + (zielName || 'Ziel').split(',')[0]);
    if (standort) bannerAktualisieren(standort);
    naviMelden();
  }

  // Nach einer neuen Route die Umgebung nachladen: feste Blitzer im Korridor
  // und die Kennungen befahrener Autobahnen. Beide Quellen merken sich ihr
  // Ergebnis und schweigen, wenn dieselbe Strecke nochmal berechnet wird -
  // sonst wuerde jede Neuberechnung waehrend der Fahrt neue Abfragen ausloesen
  // und Overpass sperrt einen aus.
  function umgebungNachladen(v) {
    if (!v) return;                       // Filter hat alles verworfen
    if (modus === 'auto') blitzerNachladen(true);
    // Kurz warten: direkt davor lief die Adresssuche ueber denselben Dienst,
    // und Nominatim drosselt bei zwei Anfragen in derselben Sekunde.
    // Die Kennungen gehoeren zur gewaehlten Strecke. Ist inzwischen eine
    // andere gewaehlt (Kachel, Neuberechnung), gilt diese Antwort nicht mehr.
    setTimeout(function () {
      if (routePunkte !== v.koord) return;
      window.Verkehr.refsErmitteln(v.messages || null, routePunkte).then(function (refs) {
        if (routePunkte !== v.koord) return;
        routeRefs = refs;
        if (verkehrAn) verkehrPruefen(true);
      });
    }, 1500);
  }

  /* ------------------------------------------------------- Fahrtdaten live */
  // Fahrzeit (ohne Stau) ab Meter `s` der Strecke. BRouter liefert je
  // Abschnitt die aufgelaufene Zeit mit: Der Rest einer Fahrt, die im Ort
  // endet, dauert laenger, als der Kilometeranteil vermuten laesst.
  function zeitProfil(v) {
    if (v.zeitProfil !== undefined) return v.zeitProfil;
    v.zeitProfil = null;
    var kopf = v.messages && v.messages[0];
    if (!kopf || v.messages.length < 3) return null;
    var iD = kopf.indexOf('Distance'), iT = kopf.indexOf('Time');
    if (iD < 0 || iT < 0) return null;
    var p = [[0, 0]], weg = 0, vorher = 0, auf = 0;
    for (var i = 1; i < v.messages.length; i++) {
      weg += parseFloat(v.messages[i][iD]) || 0;
      var t = parseFloat(v.messages[i][iT]) || 0;
      if (t < vorher) auf += vorher;      // mit Zwischenziel beginnt die Zaehlung neu
      vorher = t;
      p.push([weg, auf + t]);
    }
    if (weg > 0 && auf + vorher > 0) v.zeitProfil = p;
    return v.zeitProfil;
  }
  function restMinuten(v, s) {
    var kum = kumVon(v), ganz = kum[kum.length - 1] || 1;
    var teil = Math.max(0, Math.min(1, s / ganz)), p = zeitProfil(v);
    if (!p) return v.min * (1 - teil);
    var ende = p[p.length - 1], soll = teil * ende[0], i = 1;
    while (i < p.length - 1 && p[i][0] < soll) i++;
    var a = p[i - 1], b = p[i];
    var t = a[1] + (b[0] > a[0] ? (soll - a[0]) / (b[0] - a[0]) : 1) * (b[1] - a[1]);
    return v.min * (1 - t / ende[1]);
  }

  // Waehrend der Fahrt zaehlen Restzeit und Ankunft runter. Die Statuszeile
  // wird nur ueberschrieben, wenn dort seit ein paar Sekunden nichts Neues
  // steht - Meldungen wie "Stau voraus" sollen erst gelesen werden koennen.
  function fahrdatenZeigen(ll) {
    if (!kumWeg.length || Date.now() - infoStand < 5000) return;
    var pos = lotAufStrecke(ll);
    if (!pos) return;
    var gesamt = kumWeg[kumWeg.length - 1];
    var rest = gesamt - pos.s;
    var v = varianten[variante];
    if (!v || rest < 30) return;
    var restMin = restMinuten(v, pos.s);
    // Nur der Stau, der noch vor einem liegt - durchfahrener kostet nichts mehr
    var stau = stauAufRoute(Math.max(0, pos.idx - 1));
    // Einzelne Teile, damit der Navimodus Ankunft und Rest gross zeigen kann (v53,
    // Florian 04.11.2026: „die sind ja winzig“); ausserhalb trennt CSS mit " · "
    var st = $('status');
    st.textContent = '';
    function teil(klasse, text) {
      var e = document.createElement('span');
      e.className = klasse; e.textContent = text; st.appendChild(e);
    }
    // Zwei Zeilen statt vier (v61, Florian 27.12.2026: „unten ist überproportional
    // hoch“): oben Ankunft, Minuten, Kilometer - unten Stau und Ziel. Der Ort
    // steht vorn, damit beim Abschneiden nicht ausgerechnet er fehlt.
    var km = rest / 1000;
    teil('st-an', 'an ' + uhrzeit(restMin + stau));
    teil('st-rest', Math.round(restMin + stau) + ' min · ' +
      (km < 10 ? km.toFixed(1).replace('.', ',') : Math.round(km)) + ' km');
    var unten = document.createElement('span');
    unten.className = 'st-unten';
    function klein(klasse, text) {
      var e = document.createElement('span');
      e.className = klasse; e.textContent = text; unten.appendChild(e);
    }
    if (stau) klein('st-stau', '+' + stau + ' min Stau');
    // Ohne Verkehrsdaten ist "kein Stau" keine Aussage - dazusagen
    else if (verkehrLuecke) klein('st-warn', '⚠ ohne Staudaten');
    var zt = (zielName || 'Ziel').split(/\s*,\s*/).filter(Boolean);
    klein('st-ziel', '→ ' + (zt.length > 1 ? zt[zt.length - 1] + ', ' + zt.slice(0, -1).join(', ') : zt[0]));
    st.appendChild(unten);
  }

  /* ---------------------------------------------------- Tempolimit-Schild */
  // Das Limit je Abschnitt steckt schon in BRouters Antwort (maxspeed in
  // `messages`, siehe strassenArten). Zugeordnet wird ueber den Fortschritt
  // auf der Strecke: jede messages-Zeile beschreibt das Stueck BIS zu ihrem
  // Punkt. Frueher galt der naechstgelegene Zeilenpunkt - das ist das ENDE
  // des vorigen Stuecks, und am Anfang einer 30er-Zone stand noch die 50.
  // Beim Ersatzdienst (OSRM) gibt es keine messages: dann kein Schild.
  function limitAus(tags) {
    // Gegen die Zeichenrichtung des Wegs gilt maxspeed:backward
    var richtung = tags.reversedirection === 'yes' ? tags['maxspeed:backward'] : tags['maxspeed:forward'];
    var w = richtung || tags.maxspeed || '';
    // Nur echte Zahlen. none/signals/urban/rural/unknown (BRouter-Platzhalter)
    // sind kein Wert fuers Schild - lieber keins als ein geratenes.
    if (!/^\d{1,3}$/.test(w)) return null;
    var z = parseInt(w, 10);
    return z >= 5 && z <= 130 ? z : null;
  }

  function limitHier(ll) {
    if (!abschnitte) return null;
    var pos = lotAufStrecke(ll);
    if (!pos || pos.d > 40) return null;   // abseits: unbekannt
    for (var r = 0; r < abschnitte.length; r++) {
      if (abschnitte[r].idx >= pos.idx) return abschnitte[r].limit;
    }
    return null;
  }

  function tempoEcke(ll) {
    var ecke = $('tempoecke');
    if (!routePunkte.length || !ziel || angekommen) { ecke.hidden = true; return; }
    ecke.hidden = false;
    var jetzt = $('tempojetzt');
    jetzt.textContent = tempoKmh > 2 ? Math.round(tempoKmh) : '–';

    limitAktuell = modus === 'rad' ? null : limitHier(ll);
    var schild = $('temposchild');
    schild.hidden = !limitAktuell;
    // Ab 5 drueber wird die eigene Tempozahl rot - dezent, ohne Blinken
    jetzt.classList.toggle('drueber', !!limitAktuell && tempoKmh > limitAktuell + 5);
    if (!limitAktuell) { limitGesagt = null; return; }
    schild.textContent = limitAktuell;
    // Ab 8 drueber einmal ansagen; erneut erst, wenn man zwischendurch
    // wieder im Limit war (sonst plappert es an der Schwelle)
    if (tempoKmh > limitAktuell + 8) {
      // Wechselt das Limit gleich wieder (30-40-30), nicht jedes Mal
      if (limitGesagt !== limitAktuell && Date.now() - limitGesagtUm > 30000) {
        limitGesagt = limitAktuell; limitGesagtUm = Date.now();
        // Sonst blieb die zweite Warnung stumm, wenn seit der ersten nichts
        // anderes gesagt wurde (gleicher Text = Wiederholsperre in sagen())
        letzterText = '';
        sagen('Tempolimit ' + limitAktuell);
        uhrEreignis('tempolimit', { kennung: uhrFahrt + '-tempo' + Math.floor(Date.now() / 1000), text: 'Tempo ' + limitAktuell });
      }
    } else if (tempoKmh <= limitAktuell) limitGesagt = null;
  }

  /* ------------------------------------------- Spurfuehrung und Strassennamen */
  // BRouter kennt weder Spuren noch Strassennamen, der offene OSRM-Dienst
  // schon: je Schritt Name, Nummer (ref), Wegweiser-Ziele und je Kreuzung die
  // Spurpfeile. Eine Anfrage je Route; geheftet wird ueber den Ort an unsere
  // Abbiegehinweise. OSRM rechnet aber seinen EIGENEN Weg - deshalb wird
  // jeder Schritt geprueft, ob er wirklich dort weiterfaehrt, wo wir fahren.
  var SPURPFEIL = { 'uturn': '⤸', 'sharp left': '↙', 'left': '←', 'slight left': '↖',
                    'straight': '↑', 'none': '↑',
                    'slight right': '↗', 'right': '→', 'sharp right': '↘',
                    'merge to left': '↰', 'merge to right': '↱' };
  var spurSpeicher = { kennung: null, orte: [] };

  // OSRM-Wegweiser: "B 28, B 28, , : Hechingen, Herrenberg, Reutlingen"
  // -> "Hechingen, Herrenberg" (Orte nach dem Doppelpunkt, hoechstens zwei)
  function zieleText(d) {
    if (!d) return '';
    var teile = String(d).split(':'), liste = [];
    teile[teile.length - 1].split(',').forEach(function (o) {
      o = o.trim();
      if (o && liste.indexOf(o) < 0) liste.push(o);
    });
    return liste.slice(0, 2).join(', ');
  }

  // Stuetzpunkte fuer OSRM. Ohne sie rechnet OSRM seinen eigenen Weg, und
  // wo der von unserem abweicht, fehlen Strassennamen und Spuren (gemessen
  // Rottenburg: die letzten drei Abbiegungen ohne Namen). Mit Punkten entlang
  // UNSERER Route (waypoints: nur Durchfahrt, keine Zwischenziele) faehrt
  // OSRM denselben Weg. Die Punkte liegen mitten auf Abschnitten ab 40 m:
  // auf Knoten (Kreuzungen) rasteten sie auf die Querstrasse ein und OSRM
  // drehte Schleifen (gemessen: 7,9 statt 5,3 km). Die Richtung (bearings)
  // haelt sie auf der richtigen Fahrbahn. Je ein Punkt kurz nach jeder
  // Abbiegung legt sie fest, dazwischen hoechstens alle FUELL Meter einer.
  function stuetzpunkte(punkte) {
    var n = routePunkte.length;
    if (n < 2 || kumWeg.length !== n) return null;
    var gesamt = kumWeg[n - 1], fuell = Math.max(800, gesamt / 70);
    var pflicht = {};
    hinweise.forEach(function (h) {
      if (h.s == null || h.idx == null) return;
      for (var i = Math.max(1, h.idx); i < n && kumWeg[i - 1] <= h.s + 400; i++) {
        if (kumWeg[i] - kumWeg[i - 1] >= 40) { pflicht[i] = true; return; }
      }
    });
    // Zwischenziele bleiben echte Wegpunkte (dort darf OSRM wenden)
    var halte = [], ab = 0;
    stopps.forEach(function (sp) {
      var best = -1, bd = Infinity;
      for (var i = ab; i < n; i++) {
        var d = abstand(routePunkte[i], sp.ort);
        if (d < bd) { bd = d; best = i; }
      }
      if (best >= 0 && bd < 300) { halte.push({ s: kumWeg[best], ort: sp.ort }); ab = best; }
    });
    var liste = [{ ort: punkte[0], halt: true }], letzte = 0, hi = 0;
    for (var i = 1; i < n; i++) {
      var len = kumWeg[i] - kumWeg[i - 1], mitte = kumWeg[i - 1] + len / 2;
      while (hi < halte.length && halte[hi].s <= mitte) {
        liste.push({ ort: halte[hi].ort, halt: true }); letzte = halte[hi].s; hi++;
      }
      if (len < 40 || mitte < 60 || mitte > gesamt - 60) continue;
      if (!pflicht[i] && mitte - letzte < fuell) continue;
      var a = routePunkte[i - 1], b = routePunkte[i];
      liste.push({ ort: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
                   kurs: Math.round(window.Verkehr.peilung(a, b)) });
      letzte = mitte;
    }
    for (; hi < halte.length; hi++) liste.push({ ort: halte[hi].ort, halt: true });
    liste.push({ ort: punkte[punkte.length - 1], halt: true });
    if (liste.length - halte.length <= 2) return null;    // nichts zu stuetzen
    var wege = [];
    liste.forEach(function (p, i) { if (p.halt) wege.push(i); });
    return OSRM + liste.map(function (p) { return p.ort[1].toFixed(6) + ',' + p.ort[0].toFixed(6); }).join(';') +
      '?steps=true&overview=false&geometries=geojson&continue_straight=true' +
      '&waypoints=' + wege.join(';') +
      '&bearings=' + liste.map(function (p) { return p.halt ? '' : p.kurs + ',40'; }).join(';') +
      '&radiuses=' + liste.map(function (p) { return p.halt ? 'unlimited' : '40'; }).join(';');
  }

  function osrmHolen(url) {
    return hol(url, 20000)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return d && d.code === 'Ok' && d.routes && d.routes[0] ? d : null; })
      .catch(function () { return null; });
  }

  function spurenErmitteln(punkte) {
    var gestuetzt = stuetzpunkte(punkte);
    var kennung = punkte.map(function (p) { return p[0].toFixed(4) + p[1].toFixed(4); }).join('|') +
                  '#' + (gestuetzt ? routePunkte.length + ':' + Math.round(kumWeg[kumWeg.length - 1]) : '');
    if (spurSpeicher.kennung === kennung) return Promise.resolve(spurSpeicher.orte);
    var koords = punkte.map(function (p) { return p[1] + ',' + p[0]; }).join(';');
    var schlicht = OSRM + koords + '?steps=true&overview=false&geometries=geojson';
    // Klappt es mit Stuetzpunkten nicht (Punkt neben jeder Strasse), wie frueher
    return (gestuetzt ? osrmHolen(gestuetzt) : Promise.resolve(null))
      .then(function (d) { return d || osrmHolen(schlicht); })
      .then(function (d) {
        var orte = [];
        if (d && d.routes && d.routes[0]) {
          d.routes[0].legs.forEach(function (leg) {
            (leg.steps || []).forEach(function (st) {
              if (!st.maneuver || st.maneuver.type === 'arrive') return;
              var kreuzung = (st.intersections || [])[0];
              orte.push({
                ort: [st.maneuver.location[1], st.maneuver.location[0]],
                name: st.name || '',
                ref: String(st.ref || '').split(';')[0].trim(),
                ziele: zieleText(st.destinations),
                ausfahrt: st.exits ? String(st.exits).split(';')[0].trim() : '',
                geo: ((st.geometry && st.geometry.coordinates) || []).map(function (c) { return [c[1], c[0]]; }),
                spuren: kreuzung && kreuzung.lanes ? kreuzung.lanes.map(function (l) {
                  return {
                    zeichen: (l.indications || []).map(function (i) {
                      return SPURPFEIL[i] || '↑';
                    }).join(''),
                    an: !!l.valid
                  };
                }) : null
              });
            });
          });
        }
        // Nur Brauchbares merken - ein Fehlschlag soll beim naechsten Mal
        // neu versucht werden
        if (orte.length) spurSpeicher = { kennung: kennung, orte: orte };
        return orte;
      })
      .catch(function () { return []; });
  }

  // Kurzname einer Strasse: Nummer vor Name ("B 27" statt "Stuttgarter Str.")
  function strassenName(st) { return st ? (st.ref || st.name || '') : ''; }

  // Punkt `meter` weit entlang eines Linienzugs
  function punktEntlang(geo, meter) {
    for (var i = 1; i < geo.length; i++) {
      var d = abstand(geo[i - 1], geo[i]);
      if (d >= meter) {
        var t = meter / Math.max(d, 0.01);
        return [geo[i - 1][0] + t * (geo[i][0] - geo[i - 1][0]),
                geo[i - 1][1] + t * (geo[i][1] - geo[i - 1][1])];
      }
      meter -= d;
    }
    return geo[geo.length - 1];
  }

  // Faehrt der OSRM-Schritt hinter dem Abbiegepunkt dort weiter, wo unsere
  // Route weiterfaehrt? Geprueft 60 m hinter dem Manoever.
  function schrittPasst(st, h) {
    if (!st.geo || st.geo.length < 2 || h.idx == null || h.s == null) return false;
    var p = punktEntlang(st.geo, 60);
    for (var i = Math.max(1, h.idx); i < routePunkte.length && kumWeg[i - 1] <= h.s + 250; i++) {
      if (punktZuStrecke(p, routePunkte[i - 1], routePunkte[i]) < 12) return true;
    }
    return false;
  }

  // Wo auf der eigenen Route welche Strasse gilt: die Route wird alle 40 m
  // abgetastet, und nur wo ein OSRM-Abschnitt hoechstens 20 m daneben liegt,
  // bekommt die Stelle dessen Namen. Wo die Wege auseinandergehen, bleibt
  // die Strasse unbekannt - lieber nichts als etwas Falsches.
  // Ergebnis: Laeufe [{von, bis, name}] in Metern ab Routenanfang.
  var TAKT = 40;
  function strassenLaufBauen(orte) {
    var n = routePunkte.length;
    if (n < 2 || kumWeg.length !== n || !orte.length) return null;
    var stuecke = [];
    orte.forEach(function (st, k) {
      for (var i = 1; i < st.geo.length; i++) stuecke.push({ a: st.geo[i - 1], b: st.geo[i], k: k });
    });
    if (!stuecke.length) return null;
    var zeiger = 0;
    // Erst vorwaerts in der Naehe suchen (beide Wege laufen in derselben
    // Richtung); nur wenn dort nichts liegt und `weit`, bis zum Ende - so
    // findet die Zuordnung auch nach einem Stueck Abweichung wieder zurueck.
    function naechster(p, weit) {
      function suche(bis) {
        var best = -1, bd = 20;
        for (var i = zeiger; i < bis; i++) {
          var d = punktZuStrecke(p, stuecke[i].a, stuecke[i].b);
          if (d < bd) { bd = d; best = i; }
        }
        return best;
      }
      var b = suche(Math.min(stuecke.length, zeiger + 150));
      if (b < 0 && weit) b = suche(stuecke.length);
      if (b < 0) return -1;
      zeiger = b;
      return stuecke[b].k;
    }
    var proben = [], j = 1, gesamt = kumWeg[n - 1];
    for (var s = 0, z = 0; s <= gesamt; s += TAKT, z++) {
      while (j < n - 1 && kumWeg[j] < s) j++;
      var t = Math.max(0, Math.min(1, (s - kumWeg[j - 1]) / Math.max(1, kumWeg[j] - kumWeg[j - 1])));
      var a = routePunkte[j - 1], b = routePunkte[j];
      proben.push(naechster([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])], z % 10 === 0));
    }
    // Einzelne Aussetzer an Kreuzungen ueberbruecken
    for (var i = 1; i < proben.length - 1; i++) {
      if (proben[i] < 0 && proben[i - 1] >= 0 && proben[i + 1] >= 0 &&
          strassenName(orte[proben[i - 1]]) === strassenName(orte[proben[i + 1]])) proben[i] = proben[i - 1];
    }
    var laeufe = [];
    proben.forEach(function (k, z) {
      var name = k < 0 ? null : strassenName(orte[k]);
      var letzter = laeufe[laeufe.length - 1];
      if (letzter && letzter.name === name) { letzter.bis = z * TAKT + TAKT / 2; return; }
      laeufe.push({ von: Math.max(0, z * TAKT - TAKT / 2), bis: z * TAKT + TAKT / 2, name: name });
    });
    return { koord: routePunkte, laeufe: laeufe };
  }

  // Strasse an der Stelle s der Route: { name, rest } oder null
  function strasseBei(s) {
    if (!strassenLauf || strassenLauf.koord !== routePunkte) return null;
    var l = strassenLauf.laeufe;
    for (var i = 0; i < l.length; i++) {
      if (l[i].von <= s && s < l[i].bis) return l[i].name ? { name: l[i].name, rest: l[i].bis - s } : null;
    }
    return null;
  }

  function spurenAnheften(punkte) {
    var fuer = routePunkte;
    spurenErmitteln(punkte).then(function (orte) {
      if (routePunkte !== fuer || !orte.length) return;   // inzwischen andere Route
      strassenLauf = strassenLaufBauen(orte);
      hinweise.forEach(function (h) {
        var best = null, bd = Infinity;
        orte.forEach(function (o) {
          var d = abstand(h.ort, o.ort);
          if (d < 40 && d < bd) { bd = d; best = o; }
        });
        // Biegt OSRM an derselben Kreuzung anders ab, gehoeren Spuren und
        // Name zu SEINEM Weg - dann lieber keine
        if (best && !schrittPasst(best, h)) best = null;
        if (best) {
          h.strasse = { name: best.name, ref: best.ref, ziele: best.ziele, ausfahrt: best.ausfahrt };
        } else if (h.s != null) {
          var nach = strasseBei(h.s + 60);
          h.strasse = nach ? { name: nach.name, ref: '', ziele: '', ausfahrt: '' } : null;
        }
        if (best && best.spuren) {
          h.spuren = best.spuren;
          // Spuransage nur, wenn sie etwas hinzufügt. Auf welcher Seite die
          // gültigen Spuren liegen, sagt für sich genommen nichts: wer rechts
          // abbiegt, fährt ohnehin rechts.
          var n = best.spuren.length, seite = null;
          if (n >= 3) {
            var gueltig = [];
            best.spuren.forEach(function (sp, i) { if (sp.an) gueltig.push(i); });
            if (gueltig.length && gueltig.length < n) {
              if (gueltig[0] >= n - gueltig.length) seite = 'rechts';
              else if (gueltig[gueltig.length - 1] < gueltig.length) seite = 'links';
            }
          }
          var eigene = seiteVon(h);
          // Gemeldet am 08.10.2026: "rechts abbiegen, rechts einordnen, dann
          // links abbiegen". Die Spurseite gehört zur AKTUELLEN Straße, die
          // zweite Abbiegung aber zur nächsten - und wer gleich danach links
          // muss, stand damit auf der falschen Spur. Zwei Regeln daraus:
          //   1. Seite gleich wie die Abbiegerichtung: nichts sagen.
          //   2. Zweite Abbiegung in die andere Richtung: Spuransage weg,
          //      stattdessen die Verkettung betonen ("dann sofort links").
          if (seite && seite !== eigene) h.einordnen = seite + ' einordnen';
          if (h.danachSeite && eigene && h.danachSeite !== eigene) h.einordnen = null;
        }
      });
      if (standort) sicher(bannerAktualisieren, standort);
      naviMelden();
    });
  }

  /* --------------------------------------------------------------- Abbiegen */
  // Über den Winkel statt über BRouters Befehlsnummern, wo es geht: die
  // Nummern sind nirgends verbindlich dokumentiert, der Winkel ist eindeutig
  // (negativ = links, positiv = rechts). Nur beim Kreisverkehr hilft die
  // Nummer weiter, weil dort die Ausfahrt mitgeliefert wird.
  var KREISVERKEHR = { 13: 'rechts', 14: 'links' };
  var ZAHLWORT = ['', 'erste', 'zweite', 'dritte', 'vierte', 'fünfte', 'sechste'];

  function winkelText(w) {
    var a = Math.abs(w), seite = w < 0 ? 'links' : 'rechts';
    if (a < 25)  return 'geradeaus';
    if (a < 60)  return 'leicht ' + seite;
    if (a < 120) return seite + ' abbiegen';
    return 'scharf ' + seite;
  }

  // Welche Seite ein BRouter-Befehl meint. Gebraucht, wo der Winkel zu flach
  // ist, um die Richtung zu tragen: Ausfahrten und Gabelungen liegen oft
  // unter 25 Grad (gemessen: B27-Ausfahrt mit 12 Grad).
  var SEITE = { 2: 'links', 3: 'links', 4: 'links', 8: 'links', 17: 'links',
                5: 'rechts', 6: 'rechts', 7: 'rechts', 9: 'rechts', 18: 'rechts' };

  // Strassenart je Abschnitt aus BRouters messages: jede Zeile beschreibt
  // das Stueck BIS zu ihrem Punkt. Die Punkte stehen dort als Ganzzahl mit
  // sechs Nachkommastellen - genau wie in der Geometrie, also exakt
  // vergleichbar. Ergebnis: [{ idx: Endpunkt, hw: highway-Wert }] in
  // Fahrtrichtung.
  function strassenArten(v) {
    if (v.abschnitte !== undefined) return v.abschnitte;
    v.abschnitte = null;
    var m = v.messages;
    if (!m || m.length < 2) return null;
    var kopf = m[0];
    var iLon = kopf.indexOf('Longitude'), iLat = kopf.indexOf('Latitude');
    var iT = kopf.indexOf('WayTags');
    if (iLon < 0 || iLat < 0 || iT < 0) return null;
    var raus = [], j = 0, n = v.koord.length;
    for (var r = 1; r < m.length; r++) {
      var lon = parseInt(m[r][iLon], 10), lat = parseInt(m[r][iLat], 10);
      var k = j;
      while (k < n && (Math.round(v.koord[k][1] * 1e6) !== lon ||
                       Math.round(v.koord[k][0] * 1e6) !== lat)) k++;
      if (k >= n) continue;               // nicht gefunden - Zeile auslassen
      var tags = tagsAus(m[r][iT]);
      raus.push({ idx: k, hw: tags.highway || '', limit: limitAus(tags) });
      j = k + 1;
    }
    v.abschnitte = raus.length ? raus : null;
    return v.abschnitte;
  }
  // "highway=primary maxspeed=50" -> { highway: 'primary', maxspeed: '50' }
  function tagsAus(text) {
    var tags = {};
    String(text || '').split(' ').forEach(function (p) {
      var j = p.indexOf('=');
      if (j > 0) tags[p.slice(0, j)] = p.slice(j + 1);
    });
    return tags;
  }
  // Strassenart des Abschnitts, der am Routenpunkt `bis` endet
  function wegBis(arten, bis) {
    for (var r = 0; r < arten.length; r++) if (arten[r].idx >= bis) return arten[r].hw;
    return '';
  }
  // Ausfahrt = von Autobahn oder Kraftfahrstrasse auf eine Rampe (*_link)
  function istAusfahrt(arten, k) {
    return !!arten && /^(motorway|trunk)$/.test(wegBis(arten, k)) &&
           /_link$/.test(wegBis(arten, k + 1));
  }

  // Seite eines Hinweises - aus dem Text, nicht aus dem Winkel: bei "halten"
  // ist der Winkel nachträglich verbogen, der Text stimmt immer.
  function seiteVon(h) {
    if (/links/.test(h.text)) return 'links';
    if (/rechts/.test(h.text)) return 'rechts';
    return null;
  }
  // Zwei Abbiegungen dicht hintereinander verketten. Die Seite der zweiten
  // wird mitgeschrieben: danach entscheidet sich, ob eine Spuransage hilft
  // oder in die Irre führt (siehe spurenAnheften).
  function kettenBauen(l) {
    l.forEach(function (h, i) {
      var n = l[i + 1];
      if (!n) return;
      var d = abstand(h.ort, n.ort);
      if (d >= 180) return;
      h.danach = n.text;
      h.danachM = d;
      h.danachSeite = seiteVon(n);
    });
  }

  function hinweiseBauen(v) {
    if (v.osrmSteps) {
      var l = osrmHinweise(v);
      kettenBauen(l);
      return l;
    }
    var arten = strassenArten(v);
    var liste = v.hinweise.map(function (h) {
      var k = Math.min(h[0], v.koord.length - 1);
      var befehl = h[1], w = h[4] || 0;
      // Befehl 1 heisst "weiterfahren". "In 400 Metern geradeaus" hilft
      // niemandem und verdeckt den naechsten echten Hinweis.
      if (befehl === 1) return null;
      var kreis = KREISVERKEHR[befehl];
      if (kreis) {
        var kt = h[2] ? 'im Kreisverkehr die ' + (ZAHLWORT[h[2]] || h[2] + '.') + ' Ausfahrt'
                      : winkelText(w);
        return kt === 'geradeaus' ? null : { ort: v.koord[k], idx: k, winkel: 0, text: kt, kreis: true };
      }
      var seite = SEITE[befehl] || (w < 0 ? 'links' : 'rechts');
      var text = winkelText(w);
      if ((befehl === 17 || befehl === 18 || istAusfahrt(arten, k)) && Math.abs(w) < 60) {
        // Frueher fiel die Ausfahrt unter 25 Grad als "geradeaus" weg - und
        // der Banner zeigte bis dahin die Abbiegung danach
        text = seite + ' halten – Ausfahrt';
      } else if (text === 'geradeaus') {
        // Flache Gabelung: BRouter kennt die Seite, der Winkel ist zu klein
        // fuer "leicht rechts". Ohne Seite bleibt es still.
        if (!SEITE[befehl]) return null;
        text = seite + ' halten';
      }
      // Pfeil fuer "halten" leicht schraeg, damit er nicht wie geradeaus aussieht
      if (/halten/.test(text)) w = (seite === 'links' ? -1 : 1) * Math.max(Math.abs(w), 20);
      return { ort: v.koord[k], idx: k, winkel: w, text: text, kreis: false };
    }).filter(Boolean);

    // Zwei Abbiegungen dicht hintereinander zusammenfassen - im Auto braucht
    // man beide auf einmal, sonst kommt die zweite zu spät.
    kettenBauen(liste);
    return liste;
  }

  // "4,2 km" / "650 m" - beim Naeherkommen in immer feineren Schritten
  function wegText(m) {
    if (m < 300) return Math.round(m / 10) * 10 + ' m';
    if (m < 975) return Math.round(m / 50) * 50 + ' m';
    return (m / 1000).toFixed(m < 9950 ? 1 : 0).replace('.', ',') + ' km';
  }
  function sprechWeg(m) {
    if (m < 300) return Math.round(m / 10) * 10 + ' Metern';
    if (m < 975) return Math.round(m / 50) * 50 + ' Metern';
    return (m / 1000).toFixed(1).replace('.', ',') + ' Kilometern';
  }

  // Strassenname zum Vorlesen: "Stuttgarter Str." -> "die Stuttgarter
  // Straße", "B 27" -> "die B 27". Wo der Artikel nicht sicher ist, kommt
  // null - dann sagt die Ansage den Namen lieber gar nicht.
  function mitArtikel(n) {
    if (!n) return null;
    if (/^[A-Z]{1,2} ?\d/.test(n)) return 'die ' + n;
    if (/^(Am|An|Auf|Im|In|Zum|Zur|Unter|Hinter|Vor|Beim?|Über)\s/.test(n)) return null;
    n = n.replace(/([Ss])tr\.(?=\s|$)/g, '$1traße');
    if (/(straße|allee|gasse|steige|staffel|brücke|chaussee|promenade|halde)$/i.test(n)) return 'die ' + n;
    if (/(weg|platz|ring|damm|steg|pfad|graben|markt|wall)$/i.test(n)) return 'den ' + n;
    return null;
  }

  /* ------------------------------------------------- Ankunft und Beenden */
  // Ziel erreicht: Ab hier wird nichts mehr gerechnet, gemessen oder
  // angesagt - wer noch einen Parkplatz sucht, hoert kein „Route wird neu
  // berechnet“. Karte und Standort laufen weiter, bis er „Beenden“ tippt
  // (v63, Florian 30.12.2026) oder wieder wegfaehrt.
  var ZIEL_NAH = 150, ZIEL_WEG = 2000;
  function ankommen() {
    gesagt.ziel = true;
    angekommen = true;
    laeuft++;                             // laufende Rechnung verwerfen
    clearTimeout(bremsTimer); bremsTimer = null; stauSatz = '';
    angebotZu();
    sagen('Ziel erreicht');
    merken('fahrt', '');
    uhrZiel();
    $('blitzfahne').hidden = true; $('stoerfahne').hidden = true;
    tempoEcke(standort);
    info('Ziel erreicht');
    // Die Sprachfuehrung der iPhone-App erst nach dem letzten Satz abmelden
    setTimeout(function () { if (angekommen) naviMelden(); }, 4000);
    endeKnopf();
  }
  function nachAnkunft(ll) {
    if (ziel && abstand(ll, ziel) > ZIEL_WEG) fahrtBeenden(true);
  }
  // Der grosse Knopf kommt schon kurz vor dem Ziel: Wer 100 m vorher einen
  // Parkplatz findet, soll nicht bis vor die Tuer fahren muessen.
  function endeKnopf() {
    var nah = !!(ziel && routePunkte.length && (angekommen ||
      (standort && abstand(standort, ziel) < ZIEL_NAH && wegpunkte().length < 3)));
    $('k-ende').hidden = !nah;
    document.body.classList.toggle('amziel', nah);
  }
  // EIN Weg fuer den grossen Knopf und „Fahrt beenden“ im Menue: Ziel weg,
  // Ansagen, Verkehrstakt, Uhr und gemerkte Fahrt aus (zielLoeschen), dazu
  // Standort und Bildschirm-Wachhalten. Beendet er mitten in der Fahrt (Weg
  // bekannt), bleibt der Standort an - daran haengt der Blitzerwarner.
  function fahrtBeenden(faehrtWeiter) {
    var amZiel = !$('k-ende').hidden;
    schweigen();
    stopps = []; stoppMarkenZeichnen(); stoppListeZeichnen();
    zielLoeschen();
    if (!faehrtWeiter && (amZiel || tempoKmh < 15)) {
      ruhe = true;
      if (gpsId !== null) { try { navigator.geolocation.clearWatch(gpsId); } catch (e) {} gpsId = null; }
      wachLassen();
      tempoKmh = 0;
      $('gpsfahne').hidden = true;
      folgenSetzen(false);
      naviMelden();
    }
    endeKnopf();
    info('Fahrt beendet');
  }
  // Weiter geht es mit einem neuen Ziel, mit „Folgen“ oder wenn die App
  // wieder nach vorn kommt
  function ruheEnde() {
    if (!ruhe) return;
    ruhe = false;
    if (Date.now() - letzteMeldung > 30000) standort = null;    // steht vielleicht laengst woanders
    gpsGut = null;
    letzteMeldung = Date.now();
    standortStarten();
    wachHolen();
  }

  function bannerAktualisieren(ll) {
    var banner = $('banner');
    if (!ziel || !routePunkte.length) { uhrAnzeige = null; banner.hidden = true; return; }

    // Entfernung zum naechsten Hinweis ENTLANG der Strecke. Die Luftlinie
    // taeuscht in Kurven, Rampen und Schleifen: dort war ein spaeterer
    // Hinweis schon "nah", der Banner zeigte das Falsche und "Jetzt rechts
    // abbiegen" kam bei Tempo 160 ueber 500 m zu frueh.
    var beste = null, besteD = Infinity;
    var pos = lotAufStrecke(ll), aufStrecke = !!pos && pos.d < 150;
    if (aufStrecke) {
      for (var i = 0; i < hinweise.length; i++) {
        if (gesagt['weg' + i] || hinweise[i].s == null) continue;
        var rest = hinweise[i].s - pos.s;
        if (rest < -10) continue;         // schon vorbei
        if (rest < besteD) { besteD = rest; beste = i; }
      }
      if (beste !== null) besteD = Math.max(0, besteD);
    } else {
      // Abseits der Strecke: Luftlinie, bis die Neuberechnung da ist
      for (var j = 0; j < hinweise.length; j++) {
        if (gesagt['weg' + j]) continue;
        var d = abstand(ll, hinweise[j].ort);
        if (d < besteD) { besteD = d; beste = j; }
      }
    }

    var zumZiel = abstand(ll, ziel);
    banner.hidden = false;
    // Am Ziel ist, wer davor steht - oder am Ende der Strecke (Haus in der
    // Fussgaengerzone, Parkplatz daneben). Fuehrt die Strecke nur am Ziel
    // vorbei, weil vorher noch ein Zwischenziel kommt, gilt es nicht.
    var streckeRest = aufStrecke ? Math.max(0, kumWeg[kumWeg.length - 1] - pos.s) : Infinity;
    if (zumZiel < 60 ? streckeRest < 300 || (tempoKmh < 8 && wegpunkte().length < 3)
                     : streckeRest < 25 && zumZiel < 250) {
      banner.classList.add('gleich');
      $('banner-pfeil').textContent = '🏁'; $('banner-pfeil').className = '';
      $('banner-pfeil').style.transform = 'none';
      $('banner-entfernung').textContent = 'Ziel';
      $('banner-anweisung').textContent = zielName.split(',')[0] || 'erreicht';
      ['banner-strasse', 'banner-danach', 'banner-spuren', 'banner-aktuell'].forEach(function (id) { $(id).hidden = true; });
      uhrAnzeige = null;
      if (!gesagt.ziel) ankommen();
      return;
    }

    // "noch 3,1 km auf B 27" - aus dem Strassenverlauf (OSRM-Namen auf
    // unserer Route); unbekannt -> Zeile weg
    var hier = aufStrecke && pos.d < 40 ? strasseBei(pos.s) : null;
    $('banner-aktuell').hidden = !(hier && hier.rest >= 200);
    if (hier) $('banner-aktuell').textContent = 'noch ' + wegText(hier.rest) + ' auf ' + hier.name;

    // Keine Abbiegung mehr bis zum Ziel: der Banner bleibt trotzdem stehen
    // und zaehlt zum Ziel herunter
    if (beste === null) {
      var bisZiel = aufStrecke ? Math.max(0, kumWeg[kumWeg.length - 1] - pos.s) : zumZiel;
      banner.classList.remove('gleich');
      $('banner-pfeil').textContent = '🏁'; $('banner-pfeil').className = '';
      $('banner-pfeil').style.transform = 'none';
      $('banner-entfernung').textContent = 'in ' + wegText(bisZiel);
      $('banner-anweisung').textContent = 'Ziel · ' + (zielName.split(',')[0] || 'erreicht');
      ['banner-strasse', 'banner-danach', 'banner-spuren'].forEach(function (id) { $(id).hidden = true; });
      uhrAnzeige = { h: null };
      return;
    }

    var h = hinweise[beste];
    if (besteD < 18) gesagt['weg' + beste] = true;

    // Unter 300 m (bei Tempo mehr) gross und orange
    banner.classList.toggle('gleich', besteD < Math.max(modus === 'rad' ? 120 : 300, tempoKmh * 3));
    $('banner-pfeil').textContent = h.kreis ? '↻' : '↑';
    // Gezeichnet wird der Pfeil per CSS (stil.css) - das Zeichen bleibt fuer Vorleser
    $('banner-pfeil').className = h.kreis ? 'kreis' : 'pfeil';
    $('banner-pfeil').style.transform =
      h.kreis ? 'none' : 'rotate(' + Math.max(-135, Math.min(135, h.winkel)) + 'deg)';
    $('banner-entfernung').textContent = besteD < 30 ? 'jetzt' : 'in ' + wegText(besteD);
    $('banner-anweisung').textContent = h.text;

    // Wohin es geht: "auf B 27 Richtung Stuttgart", "Ausfahrt 12 · Richtung
    // Herrenberg". Bleibt man auf derselben Strasse, faellt "auf ..." weg.
    // Verglichen wird mit der Strasse kurz VOR dem Manoever - nicht mit der
    // unter dem Auto, die wechselt im letzten Moment schon zur neuen.
    var st = h.strasse, neuName = neuerName(h, hier);
    uhrAnzeige = { h: h, idx: beste, meter: besteD, neuName: neuName };
    var zeile = [];
    if (st && st.ausfahrt) zeile.push('Ausfahrt ' + st.ausfahrt);
    if (neuName) zeile.push('auf ' + neuName);
    if (st && st.ziele) zeile.push('Richtung ' + st.ziele);
    $('banner-strasse').hidden = !zeile.length;
    $('banner-strasse').textContent = zeile.join(' · ').replace(' · Richtung', ' Richtung');

    $('banner-danach').hidden = !h.danach;
    if (h.danach) $('banner-danach').textContent =
      'dann ' + (h.danachM < 80 ? 'sofort ' : '') + h.danach;

    // Spurleiste: welche Spuren zum Manoever fuehren
    var leiste = $('banner-spuren');
    if (h.spuren && besteD < 900) {
      leiste.hidden = false;
      leiste.innerHTML = '';
      h.spuren.forEach(function (sp) {
        var k = document.createElement('span');
        k.textContent = sp.zeichen || '↑';
        k.className = sp.an ? 'an' : '';
        leiste.appendChild(k);
      });
    } else leiste.hidden = true;

    // Zweimal ansagen: mit Vorlauf zum Einordnen, und kurz davor.
    // Bei "halten" steckt die Seite schon in der Ansage. Der Strassenname
    // kommt nur in die erste Ansage - "Jetzt" bleibt kurz.
    if (besteD < Math.max(modus === 'rad' ? 110 : 250, tempoKmh * 4.5) && !gesagt['ton' + beste]) {
      gesagt['ton' + beste] = true;
      sagen('In ' + sprechWeg(besteD) + ' ' + ansageTexte(h, neuName).ton);
      uhrManoever('vorwarnung', 'ton' + beste, h, besteD, neuName);
    } else if (besteD < Math.max(60, tempoKmh * 1.2) && !gesagt['jetzt' + beste]) {
      gesagt['jetzt' + beste] = true;
      sagen(ansageTexte(h, neuName).jetzt);
      uhrManoever('jetzt', 'jetzt' + beste, h, besteD, neuName);
    }
  }

  // Wohin es geht - verglichen mit der Strasse kurz VOR dem Manoever, nicht
  // mit der unter dem Auto (die wechselt im letzten Moment schon zur neuen).
  // Bleibt man auf derselben Strasse: ''.
  function neuerName(h, hier) {
    var st = h.strasse, neuName = st ? strassenName(st) : '';
    var davor = h.s != null ? strasseBei(Math.max(0, h.s - 60)) : hier;
    if (davor && neuName === davor.name) neuName = '';
    return neuName;
  }

  // Die beiden Ansagen zu einem Hinweis: ton mit Vorlauf (ohne "In 300
  // Metern"), jetzt kurz davor. Der Strassenname kommt nur in die erste.
  // Bei "halten" steckt die Seite schon in der Ansage.
  function ansageTexte(h, neuName) {
    var st = h.strasse;
    // "dann sofort links abbiegen" unter 80 m: das Wort sagt, dass man sich
    // nach dem Abbiegen gleich wieder einordnen muss.
    var anhang = (h.einordnen && !/halten/.test(h.text) ? ', ' + h.einordnen : '') +
                 (h.danach ? ', dann ' + (h.danachM < 80 ? 'sofort ' : '') + h.danach : '');
    var wohin = neuName ? mitArtikel(neuName) : null;
    var text = h.text.replace(' – ', ', ');
    if (wohin) text = text.replace(/ abbiegen$/, '') + ' auf ' + wohin;
    else if (st && st.ziele) text += ' Richtung ' + st.ziele.split(',')[0];
    return { ton: text + anhang, jetzt: 'Jetzt ' + h.text.replace(' – ', ', ') + anhang };
  }

  /* -------------------------------------------- Frischer Stand der Seite */
  // Die App „Werkstatt“ haelt geladene Seiten im Speicher und laedt sie beim
  // naechsten Oeffnen der Kachel NICHT neu (ZentraleController.seiten). Einen
  // Service Worker, der das auffangen koennte, laesst WKWebView ohne
  // WKAppBoundDomains nicht zu. Ergebnis am 08.10.2026: Florian startete
  // Staufunk aus der Werkstatt und bekam tagealten Code - der neue
  // Blitzerwarner und der Mikrofon-Knopf fehlten einfach. Also selbst
  // nachsehen, ob eine neuere Fassung liegt, und dann neu laden.
  var standGeprueft = 0;
  function standPruefen() {
    // Nie mitten in einer Fahrt und nicht waehrend der Fahrt ohne Ziel -
    // dann lieber beim naechsten Halt.
    if (document.hidden || ziel || tempoKmh > 20) return;
    var jetzt = Date.now();
    if (jetzt - standGeprueft < 300000) return;
    standGeprueft = jetzt;
    hol('sw.js?frisch=' + jetzt, 6000, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.text() : ''; })
      .then(function (t) {
        var m = /un-(v\d+)/.exec(t);
        if (!m || m[1] === STAND) return;
        // Hoechstens einmal je Fassung - sonst Dauerschleife, falls STAND
        // und sw.js mal auseinanderlaufen.
        try {
          if (sessionStorage.getItem('un-frisch') === m[1]) return;
          sessionStorage.setItem('un-frisch', m[1]);
        } catch (e) {}
        info('Neue Fassung ' + m[1] + ' – lade neu …');
        // Neue Adresse statt reload(): GitHub Pages haelt index.html zehn
        // Minuten im Zwischenspeicher, ein Neuladen koennte dieselbe alte
        // Seite bekommen.
        location.replace(location.pathname + '?frisch=' + m[1]);
      }, function () {});
  }

  /* ------------------------------------- Hintergrund-Navi (App „Werkstatt“) */
  // In der iPhone-App „Werkstatt“ schlaeft auch diese Seite bei gesperrtem
  // Bildschirm ein. Dann spricht die App selbst weiter - mit denselben Texten
  // und Schwellen (NaviKern.swift). Dafuer bekommt sie die fertige Route samt
  // Ansagetexten. Im Browser und als Home-Symbol fehlt funkNativ.navi: dort
  // aendert sich nichts.
  var naviNativ = !!(window.funkNativ && window.funkNativ.navi);
  var naviTimer = null, naviGesagtZahl = -1, naviNeu = false;
  function naviMelden() {
    if (!naviNativ) return;
    clearTimeout(naviTimer);
    naviTimer = setTimeout(function () {
      naviTimer = null;
      var n = window.funkNativ.navi;
      // Ohne Ansage bleibt die App nur dabei, wenn die Uhr vibrieren soll UND eine
      // Strecke da ist - ohne Ziel liefe sonst das GPS im Hintergrund fuer nichts.
      // Am Ziel und nach „Beenden“ braucht es sie gar nicht mehr.
      if (angekommen || ruhe ||
          (!sprache && !(uhrAktiv() && ziel && routePunkte.length))) { n.ende().catch(function () {}); return; }
      if (!ziel || !routePunkte.length) {
        // Ohne Ziel kann die App keine Strecke verfolgen - aber Blitzer schon.
        // Sonst schweigt sie bei gesperrtem Bildschirm genau da, wo man ohne
        // Ziel faehrt: auf der Hausstrecke.
        if (!blitzWarnen || modus !== 'auto' || !blitzer.length) {
          n.ende().catch(function () {});
          return;
        }
        naviGesagtZahl = Object.keys(gesagt).length;
        n.route({
          nurBlitzer: true,
          blitzer: blitzer.map(function (b) {
            return { ort: b.ort, mobil: !!b.mobil, tempo: b.tempo || null, richtung: b.richtung || [] };
          }),
          sprechen: sprache, uhr: uhrAktiv(), routeId: uhrFahrt, quelle: 'Staufunk',
          gesagt: Object.keys(gesagt)
        }).catch(function () {});
        return;
      }
      naviGesagtZahl = Object.keys(gesagt).length;
      n.route({
        punkte: routePunkte,
        hinweise: hinweise.map(function (h) {
          var neuName = neuerName(h, null), t = ansageTexte(h, neuName);
          // text/winkel/kreis/strasse/danach: fuer die Uhr (Pfeil, Muster, Strasse)
          return { s: h.s, ort: h.ort, ton: t.ton, jetzt: t.jetzt,
                   text: h.text, winkel: typeof h.winkel === 'number' && isFinite(h.winkel) ? Math.round(h.winkel) : null,
                   kreis: !!h.kreis, strasse: uhrStrasse(h, neuName), danach: uhrDanach(h) };
        }),
        blitzer: blitzer.map(function (b) {
          return { ort: b.ort, mobil: !!b.mobil, tempo: b.tempo || null, richtung: b.richtung || [] };
        }),
        limits: (abschnitte || []).map(function (a) { return { idx: a.idx, limit: a.limit || null }; }),
        ziel: ziel,
        stopps: stopps.filter(function (sp) { return !sp.da; }).map(function (sp) { return sp.ort; }),
        rad: modus === 'rad',
        blitzWarnen: blitzWarnen,
        sprechen: sprache, uhr: uhrAktiv(), routeId: uhrFahrt, quelle: 'Staufunk', dauer: uhrDauer(),
        gesagt: Object.keys(gesagt)
      }).catch(function () {});
    }, 800);
  }
  // Was die Seite schon gesagt hat, soll die App nicht wiederholen
  function naviGesagtMelden() {
    if (!naviNativ || naviTimer) return;
    var k = Object.keys(gesagt);
    if (k.length === naviGesagtZahl) return;
    naviGesagtZahl = k.length;
    window.funkNativ.navi.gesagt(k).catch(function () {});
  }
  // Zurueck auf der Seite: uebernehmen, was die App inzwischen gesagt hat.
  // Hat sie selbst neu berechnet, rechnet die Seite mit der naechsten
  // (frischen) Position auch neu.
  function naviStand(m) {
    if (m.umgeleitet) { naviNeu = true; return; }
    (m.gesagt || []).forEach(function (k) {
      // Blitzer mit Uhrzeit, damit auch die Warnung der App verfaellt
      if (k.indexOf('blitz') === 0) { if (!blitzGesagt(k)) gesagt[k] = Date.now(); }
      else gesagt[k] = true;
    });
    naviGesagtZahl = Object.keys(gesagt).length;
  }

  /* ------------------------------------------- Apple Watch (Funkzentrale) */
  // In den iPhone-Apps Funkzentrale und Werkstatt gibt es funkNativ.uhr: die App
  // reicht Stand und Ereignisse an die Apple Watch weiter (Pfeil, Meter, Strasse,
  // Karte; Vibrationsmuster fuer Abbiegen, Stau, Blitzer ...). Im Browser und als
  // Home-Symbol fehlt es - dort aendert sich nichts. Gemeldet wird auch bei
  // ausgeschalteter Ansage: die Uhr ist ja gerade fuer die Fahrt ohne Ton da.
  //
  // Wer meldet? Ist die Seite vorne, meldet sie selbst (hier). Schlaeft sie bei
  // gesperrtem Bildschirm, meldet die App (NaviKern) mit denselben Schwellen. Die
  // Kennung "<routeId>-ton3" ist in beiden dieselbe, damit es nur einmal vibriert.
  var uhrDa = !!(window.funkNativ && window.funkNativ.uhr);
  var uhrAn = true;                       // Einstellung "Apple Watch vibriert"
  var uhrFahrt = 0;                       // Kennung der Strecke (routeId), 0 = keine
  var uhrStreckeFertig = false, uhrStreckeVersuch = 0;
  var uhrAnzeige = null;                  // vom Banner gesetzt: { h, idx, meter, neuName }
  var uhrLetzter = { t: 0, text: '' };    // letzter Stand: wann, welche Anzeige

  function uhrAktiv() { return uhrDa && uhrAn; }
  // Nur unterwegs: sonst vibriert es am Schreibtisch, wenn das Ziel gerade gesetzt
  // ist und der Start nah an der ersten Abbiegung liegt.
  function uhrFahrend() { return unterwegs || tempoKmh >= 12; }

  // Jede neue Strecke bekommt eine neue Kennung; die Uhr holt sich dann die Linie neu
  function uhrNeueStrecke() {
    uhrFahrt = Math.max(uhrFahrt + 1, Math.floor(Date.now() / 1000));
    uhrStreckeFertig = false; uhrStreckeVersuch = 0;
    uhrAnzeige = null; uhrLetzter = { t: 0, text: '' };
  }

  // Leere Felder (undefined, null, NaN) weglassen - die Bruecke will nur Echtes
  function ohneLeer(o) {
    Object.keys(o).forEach(function (k) {
      var v = o[k];
      if (v === undefined || v === null || (typeof v === 'number' && !isFinite(v))) delete o[k];
    });
    return o;
  }

  function uhrEreignis(art, daten) {
    if (!uhrAktiv() || !uhrFahrend()) return;
    try { window.funkNativ.uhr.ereignis(art, ohneLeer(daten || {})).catch(function () {}); } catch (e) {}
  }

  function uhrEnde() {
    uhrStreckeFertig = false; uhrLetzter = { t: 0, text: '' };
    if (!uhrDa) return;
    try { window.funkNativ.uhr.ende().catch(function () {}); } catch (e) {}
  }

  // Ziel erreicht: die App laesst der Uhr danach noch ein paar Sekunden zum Anzeigen
  function uhrZiel() {
    uhrEreignis('ziel', { kennung: uhrFahrt + '-ziel', text: (zielName || '').split(',')[0] || 'Ziel erreicht' });
    uhrEnde();
  }

  // "Ausfahrt 12 · Richtung Herrenberg" / "B 27" - kurz, die Uhr hat wenig Platz
  function uhrStrasse(h, neuName) {
    var st = h.strasse, teile = [];
    if (st && st.ausfahrt) teile.push('Ausfahrt ' + st.ausfahrt);
    if (neuName) teile.push(neuName);
    else if (st && st.ziele) teile.push('Richtung ' + st.ziele.split(',')[0]);
    return teile.join(' · ');
  }
  function uhrDanach(h) { return h.danach ? (h.danachM < 80 ? 'sofort ' : '') + h.danach : ''; }
  function uhrDauer() {
    var v = varianten[variante];
    return v ? Math.round((v.min + stauAufRoute()) * 60) : null;
  }

  // Abbiegen: Vorwarnung ("ton") und "jetzt" - gleiche Schwellen wie die Ansage
  function uhrManoever(art, name, h, meter, neuName) {
    uhrEreignis(art, {
      kennung: uhrFahrt + '-' + name, meter: Math.round(meter), text: uhrStrasse(h, neuName),
      hinweis: ohneLeer({ text: h.text, winkel: typeof h.winkel === 'number' ? Math.round(h.winkel) : null, kreis: !!h.kreis })
    });
  }

  // Meter entlang der Strecke von hier bis zum Anfang eines Staukreises;
  // null, wenn die Strecke nicht hindurchfuehrt
  function uhrMeterBis(ort, radius, pos) {
    if (!pos || kumWeg.length !== routePunkte.length) return null;
    radius = radius || 220;
    var best = -1, bd = Infinity;
    for (var i = Math.max(0, pos.idx - 1); i < routePunkte.length; i++) {
      var d = abstand(routePunkte[i], ort);
      if (d < bd) { bd = d; best = i; }
    }
    if (best < 0 || bd > radius) return null;
    return Math.max(0, Math.round(kumWeg[best] - pos.s - radius));
  }

  // Der naechste Stau auf dem Weg vor uns (fuer die Kapsel auf der Uhr)
  function uhrStauVoraus(pos) {
    var beste = null;
    sperren.forEach(function (sp) {
      if (!istAuto(sp)) return;
      var min = Math.round(Math.max(sp.minuten || 0, sp.gesamt || 0));
      if (min < 1) return;
      var m = uhrMeterBis(sp.ort, sp.radius, pos);
      if (m === null || m > 30000) return;
      if (!beste || m < beste.meter) beste = { meter: m, text: 'Stau ' + min + ' min' };
    });
    return beste;
  }

  // Neuer Stau voraus (aus verkehrPruefen)
  function uhrStauMelden(neu, min) {
    var pos = standort ? lotAufStrecke(standort) : null;
    uhrEreignis('stau', {
      kennung: uhrFahrt + '-stau' + Math.round(neu[0].ort[0] * 1000),
      text: (neu.length === 1 ? 'Stau' : neu.length + ' Störungen') + ' voraus, ' + min + ' min',
      meter: pos ? uhrMeterBis(neu[0].ort, neu[0].radius, pos) : null
    });
  }

  // Die Strecke fuer die Karte auf der Uhr: hoechstens ~1500 Punkte (die App
  // vereinfacht sie weiter), und nur EINMAL je Strecke.
  function uhrStrecke() {
    var n = routePunkte.length, schritt = Math.max(1, Math.ceil(n / 1500)), aus = [];
    function rund(p) { return [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5]; }
    for (var i = 0; i < n; i += schritt) aus.push(rund(routePunkte[i]));
    if ((n - 1) % schritt) aus.push(rund(routePunkte[n - 1]));
    return aus;
  }

  // Stand der Fahrt an die Uhr: naechstes Manoever, Restweg, Stau, Position.
  // Geht raus, sobald sich fuer die Uhr etwas aendert (hoechstens alle 2 s), sonst
  // alle 6 s - die Uhr zeigt "Keine Meldung vom iPhone", wenn 15 s nichts kommt.
  function uhrStandSenden(ll) {
    if (!uhrAktiv() || !uhrFahrend() || !ziel || !routePunkte.length || document.hidden || gesagt.ziel) return;
    var jetzt = Date.now();
    var pos = lotAufStrecke(ll), aufStrecke = !!pos && pos.d < 150;
    var gesamt = kumWeg.length ? kumWeg[kumWeg.length - 1] : 0;
    var rest = aufStrecke ? Math.max(0, gesamt - pos.s) : abstand(ll, ziel);
    var a = uhrAnzeige, h = a && a.h ? a.h : null;
    var meter = h ? Math.max(0, a.meter) : null;
    var stau = aufStrecke ? uhrStauVoraus(pos) : null;
    var schluessel = [uhrFahrt, h ? a.idx : -1,
                      meter === null ? 0 : Math.round(meter / (meter > 400 ? 50 : 10)),
                      Math.round(rest / 100), stau ? stau.text : ''].join('|');
    var geaendert = schluessel !== uhrLetzter.text;
    if (jetzt - uhrLetzter.t < (geaendert ? 2000 : 6000)) return;
    uhrLetzter = { t: jetzt, text: schluessel };

    var s = ohneLeer({
      quelle: 'Staufunk', modus: modus === 'rad' ? 'rad' : 'auto', routeId: uhrFahrt,
      tempo: Math.round(tempoKmh), kurs: kurs === null ? null : Math.round(kurs)
    });
    s.pos = [ll[0], ll[1]];
    if (h) {
      s.hinweis = ohneLeer({
        text: h.text, kreis: !!h.kreis, meter: Math.round(meter),
        winkel: typeof h.winkel === 'number' ? Math.round(h.winkel) : null,
        strasse: uhrStrasse(h, a.neuName), danach: uhrDanach(h)
      });
    }
    var v = varianten[variante], restSek = null;
    if (aufStrecke && v && gesamt > 0) {
      restSek = Math.round((restMinuten(v, pos.s) + stauVorMir(Math.max(0, pos.idx - 1))) * 60);
    }
    s.rest = ohneLeer({ meter: Math.round(rest), sekunden: restSek });
    if (stau) s.stau = ohneLeer({ text: stau.text, meter: stau.meter });
    if (!uhrStreckeFertig && jetzt - uhrStreckeVersuch > 5000) {
      s.route = uhrStrecke();
      uhrStreckeVersuch = jetzt;
    }
    var fahrt = uhrFahrt, mitRoute = !!s.route;
    window.funkNativ.uhr.stand(s).then(function () {
      if (mitRoute && fahrt === uhrFahrt) uhrStreckeFertig = true;
    }, function () {});
  }

  // Banner-Hoehe als CSS-Variable: die Fahnen darunter rutschen genau so
  // weit, wie der Banner gerade hoch ist (mit Strasse, Spuren, "dann ...")
  function bannerHoeheMelden() {
    var b = $('banner');
    function melden() {
      document.documentElement.style.setProperty('--banner-h', (b.hidden ? 0 : b.offsetHeight) + 'px');
    }
    if (window.ResizeObserver) new ResizeObserver(melden).observe(b);
    melden();
  }

  // Neuberechnung wie bei den grossen Navis - aber erst nach drei Messungen
  // abseits, damit ein GPS-Ausreisser nicht gleich eine neue Route auslöst.
  function abweichungPruefen(ll) {
    if (!routePunkte.length) return;
    // Bei grob ungenauem Standort (Tunnel, Haeuserschlucht) nicht als
    // "abseits" zaehlen - sonst springt die Route bei jedem Ausreisser
    if (genauigkeit > 80) return;
    // 50 m sind auf Landstrassen und bei ungenauem GPS schnell erreicht;
    // zusammen mit 12 s Pause fuehrte das zu staendigem Neuberechnen, das sich
    // wie "hin und her schalten" anfuehlt. 70 m und 40 s Ruhe sind stabil,
    // ohne eine echte Abfahrt zu verschlafen.
    if (abstandZurRoute(ll) > 70) {
      abseitsZaehler++;
      if (abseitsZaehler >= 4 && Date.now() - letzteNeu > 40000) {
        letzteNeu = Date.now(); abseitsZaehler = 0;
        angebotZu();                      // die Vorschlaege gingen vom alten Weg aus
        info('Abseits der Route – berechne neu …');
        if (sprache) { letzterText = ''; sagen('Route wird neu berechnet'); }
        uhrEreignis('neuBerechnet', { kennung: uhrFahrt + '-neu' + Math.floor(Date.now() / 1000), text: 'Route wird neu berechnet' });
        route();
      }
    } else abseitsZaehler = 0;
  }

  // Ton ueber der Musik. Ohne Angabe nimmt iOS fuer die Ansage eine
  // Wiedergabe-Sitzung, die andere Apps UNTERBRICHT: Spotify pausiert und
  // kommt danach nicht von selbst wieder. 'ambient' (Audio Session API,
  // Safari ab 16.4) mischt stattdessen - die Musik laeuft weiter, die Stimme
  // liegt darueber. Preis: der Stumm-Schalter am iPhone schaltet dann auch
  // die Ansagen stumm. 'auto' ist das alte Verhalten (Schalter unter Mehr).
  // Gesetzt beim Start, beim Umschalten und vor JEDER Ausgabe - iOS soll die
  // Sitzung nie mit einer anderen Art anlegen.
  function tonSitzung() {
    try {
      if (navigator.audioSession) navigator.audioSession.type = musikWeiter ? 'ambient' : 'auto';
    } catch (e) {}
  }

  // In der App "Werkstatt" spricht auch vorne die App (funkNativ.sprechen):
  // nur so wird Spotify & Co. waehrend der Ansage leiser - speechSynthesis
  // legt die Stimme dort bloss darueber. Aeltere App-Fassungen und der
  // Browser sprechen wie bisher selbst.
  var appSpricht = !!(window.funkNativ && window.funkNativ.sprechen);
  function sagen(t) {
    if (!sprache || t === letzterText) return;
    if (naviNativ && document.hidden) return;   // hinten spricht die App (NaviKern)
    if (appSpricht) {
      letzterText = t;
      window.funkNativ.sprechen(t, { rate: 1.05 }).catch(function () {
        appSpricht = false; letzterText = ''; sagen(t);
      });
      return;
    }
    if (!('speechSynthesis' in window)) return;
    letzterText = t;
    tonSitzung();
    var u = new SpeechSynthesisUtterance(t);
    u.lang = 'de-DE'; u.rate = 1.05;
    window.speechSynthesis.speak(u);
  }
  function schweigen() {
    if (appSpricht) window.funkNativ.sprechStopp().catch(function () {});
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }

  /* ------------------------------------------------------------ Adresssuche */
  // Photons eigener Ortsbezug (&lat=&lon=) ist zu schwach: gemessen am
  // 08.10.2026 von Rottenburg aus liefert "Globus" als ersten Treffer einen
  // Globus in Singen (80 km), der Globus Baumarkt 1,6 km weiter kommt gar
  // nicht vor. &location_bias_scale macht es sogar schlimmer (dann stehen
  // Lettland und Indien oben). Was wirklich wirkt, ist &bbox.
  // Deshalb zwei Abfragen: eine im Umkreis von ~70 km, eine ohne Grenze.
  // Die nahen Treffer kommen zuerst, die fernen danach - so findet man
  // "Globus" vor der Haustür UND "Hamburg".
  var PHOTON = 'https://photon.komoot.io/api/?lang=de&limit=';

  // Kleines Zeichen vor dem Treffer: Laden, Tankstelle, Straße, Ort ...
  function ortSymbol(art, wert) {
    if (art === 'highway') return '🛣️';
    if (art === 'place' || art === 'boundary') return '🏙️';
    if (art === 'railway' || wert === 'bus_station') return '🚉';
    if (art === 'shop') return wert === 'pet' ? '🐾' : '🛒';
    if (wert === 'fuel' || wert === 'charging_station') return '⛽';
    if (wert === 'parking') return '🅿️';
    if (/^(restaurant|cafe|fast_food|pub|bar|biergarten)$/.test(wert)) return '🍴';
    if (/^(hospital|clinic|doctors|pharmacy|dentist|veterinary)$/.test(wert)) return '➕';
    if (art === 'tourism' || art === 'leisure') return '🌳';
    return '📍';
  }

  // Eine Zeile der Liste: Zeichen, Name fett, darunter Anschrift, rechts die
  // Entfernung. Der Name darf gekürzt werden, die Entfernung bleibt stehen -
  // nach ihr wird ausgesucht.
  function listenZeile(symbol, titel, adresse, weg) {
    var d = document.createElement('div');
    d.className = 'zeile2';
    function stueck(klasse, text) {
      var e = document.createElement('span');
      e.className = klasse; e.textContent = text; return e;
    }
    d.appendChild(stueck('z-sym', symbol || '📍'));
    var mitte = stueck('z-text', '');
    mitte.appendChild(stueck('z-titel', titel));
    if (adresse) mitte.appendChild(stueck('z-adr', adresse));
    d.appendChild(mitte);
    if (weg) d.appendChild(stueck('weg-wert', weg));
    return d;
  }
  // "Fressnapf, Hügelstraße 7, Tübingen" -> Name und Anschrift getrennt
  function nameTeile(n) {
    var t = (n || '').split(',');
    return { titel: t[0].trim(), adresse: t.slice(1).join(',').trim() };
  }

  // Gesprochenes aufräumen: "Navigiere zum Fressnapf in Reutlingen." soll
  // dasselbe finden wie "Fressnapf Reutlingen".
  function sprachSaeubern(t) {
    t = (t || '').trim().replace(/[.!?…,;]+$/, '').trim();
    t = t.replace(/^(bitte\s+)?(navigieren?|navigiert?|fahr(e|en)?|bring(e)?|führe?|leite|route|zeige?|suche?)\s+(mich\s+|uns\s+|mir\s+)?(bitte\s+)?(den\s+weg\s+)?/i, '');
    t = t.replace(/^ich\s+(möchte|will|muss)\s+/i, '');
    t = t.replace(/^(zum|zur|zu\s+dem|zu\s+der|zu|nach|ins|in\s+die|in\s+den|an\s+die|an\s+den|auf\s+die|auf\s+den)\s+/i, '');
    t = t.replace(/\s+(fahren|navigieren|bitte)$/i, '');
    return t.replace(/\s+in\s+(?=\S+$)/i, ' ').trim();
  }
  // "nach Hause", "zur Arbeit" oder der Name eines Favoriten: dann gleich los
  function favAusSprache(roh) {
    var s = (roh || '').toLowerCase().replace(/[.!?,]+$/, '').trim();
    var kurz = sprachSaeubern(roh).toLowerCase();
    var favs = favHolen(), fund = null;
    favs.forEach(function (f) {
      var n = f.n.toLowerCase();
      if (!fund && (n === s || n === kurz)) fund = f;
    });
    if (fund) return fund;
    var will = /(^|\s)(hause|heim|zuhause|daheim)$/.test(s) ? '\ud83c\udfe0'
             : /(^|\s)(arbeit|büro|buero)$/.test(s) ? '\ud83d\udcbc' : '';
    if (!will) return null;
    favs.forEach(function (f) { if (!fund && favSymbol(f.n) === will) fund = f; });
    return fund;
  }

  function photonTreffer(d) {
    return (d.features || []).map(function (f) {
      var pr = f.properties || {}, c = f.geometry.coordinates;
      var ort = pr.city || pr.town || pr.village || pr.county || '';
      var strasse = pr.street || (pr.osm_key === 'highway' ? pr.name : '');
      var teile = [pr.name || pr.street || ''];
      if (pr.street && pr.name && pr.street !== pr.name) teile.push(pr.street);
      if (pr.housenumber) teile[teile.length - 1] += ' ' + pr.housenumber;
      if (ort) teile.push(ort);
      // Zweizeilig zeigen (v60): oben der Name, darunter die Anschrift. Einzeilig
      // wurde "Fressnapf, Hügelstraße 7, Tübingen · 3 km" am Handy abgeschnitten
      // und fünf Fressnäpfe sahen gleich aus.
      var hausadr = pr.street ? pr.street + (pr.housenumber ? ' ' + pr.housenumber : '') : '';
      var teilort = pr.district && pr.district !== ort && !/\(/.test(pr.district) ? pr.district : '';
      var ortText = [pr.postcode, ort].filter(Boolean).join(' ') + (teilort ? '-' + teilort : '');
      var titel, adresse;
      if (pr.name && pr.osm_key !== 'highway') {
        titel = pr.name;
        // Mit Straße ohne Postleitzahl - sonst wird am Handy der Ort abgeschnitten
        adresse = [hausadr !== pr.name ? hausadr : '',
                   hausadr ? ort + (teilort ? '-' + teilort : '') : ortText].filter(Boolean).join(', ');
        // Orte und Gegenden: Land dazu, sonst steht unter "Neustadt" nichts
        if (!hausadr && pr.osm_key === 'place') {
          adresse = [pr.name !== ort ? ortText : '', pr.state,
                     pr.country && pr.country !== 'Deutschland' ? pr.country : '']
                    .filter(Boolean).join(', ');
        }
      } else {
        titel = (pr.name || pr.street || '') + (pr.housenumber ? ' ' + pr.housenumber : '');
        adresse = ortText;
      }
      return {
        // Bei einer Stadt nur der Name - sonst hiesse das Ziel "Reutlingen, Landkreis Reutlingen"
        name: (pr.osm_key === 'place' && !pr.street) ? pr.name : teile.filter(Boolean).join(', '),
        titel: titel, adresse: adresse, symbol: ortSymbol(pr.osm_key, pr.osm_value),
        // Landkreis/Bundesland sind kein Fahrziel; eine Stadt mit genau dem
        // gesuchten Namen gehoert nach oben (siehe mischen)
        gebiet: pr.type === 'county' || pr.type === 'state' || pr.type === 'country' || pr.osm_key === 'boundary',
        istOrt: pr.osm_key === 'place' && /^(city|town|village|hamlet|suburb)$/.test(pr.osm_value || ''),
        lat: c[1], lon: c[0], ort: ort, strassenname: strasse,
        hausnummer: pr.housenumber || '', teilort: pr.district || '',
        // Eine Straße ohne Hausnummer: dann lohnt die Nachfrage nach der Nummer
        nurStrasse: pr.osm_key === 'highway' && !pr.housenumber
      };
    }).filter(function (t) { return t.name; });
  }

  // Fragt Photon und schluckt jeden Fehler - der Aufrufer entscheidet
  // anhand der leeren Liste, ob der Rückfall auf Nominatim nötig ist.
  // `anzahl` ist in der Nähe bewusst hoch: Photon sortiert auch innerhalb
  // einer bbox nach Bedeutung, nicht nach Entfernung. Mit 7 Treffern fiel
  // der Globus in Rottenburg (8,7 km) komplett aus der Liste, während Horb
  // (28 km) obenstand; mit 20 ist er dabei und die Sortierung nach
  // Entfernung zieht ihn nach oben. Gemessen am 08.10.2026.
  function photonFragen(text, extra, anzahl) {
    return hol(PHOTON + (anzahl || 7) + '&q=' + encodeURIComponent(text) + (extra || ''), 8000)
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(photonTreffer)
      .catch(function () { return []; });
  }

  /* ------------------------------------------- Stimmt der Punkt zur Anschrift? */
  // „Hier als Favorit speichern“ nimmt den Standort. Tippt man dazu eine
  // Anschrift ein und steht gerade woanders, heisst das Ziel richtig und liegt
  // falsch - so fuhr Staufunk am 27.12.2026 in die falsche Stadt, und
  // die Route sah nur „komisch“ aus. Seit v61 wird jedes gespeicherte Ziel mit
  // Anschrift einmal gegen die Adresssuche gehalten und notfalls berichtigt.
  function glatt(s) {
    return String(s || '').toLowerCase().replace(/ß/g, 'ss').replace(/str\.?(?=$|\s|\d)/g, 'strasse')
      .replace(/[\s\-.]/g, '');
  }
  // "Laden, Gartenstraße 7, Reutlingen" oder "Gartenstraße 7 Reutlingen"
  function anschriftLesen(name) {
    var teile = String(name || '').split(/\s*[,·]\s*/).filter(Boolean);
    for (var i = 0; i < teile.length; i++) {
      var t = teile[i].match(/^(.*[a-zäöüß.])\s+(\d{1,4}\s?[a-z]?)(?:\s+(?:\d{5}\s+)?([a-zäöü][^\d]+))?$/i);
      if (!t) continue;
      var ort = t[3] || (i < teile.length - 1 ? teile[teile.length - 1].replace(/^\d{5}\s+/, '') : '');
      return { strasse: t[1], nr: t[2].replace(/\s/g, ''), ort: ort };
    }
    return null;
  }
  // Liefert { punkte, genau } oder null. Nur gleiche Straße im gleichen Ort
  // zählt - lieber nichts finden als ein richtiges Ziel verbiegen.
  function anschriftSuchen(a) {
    var ort = glatt(a.ort);
    function passende(liste) {
      return liste.filter(function (t) {
        return glatt(t.strassenname) === glatt(a.strasse) &&
               [glatt(t.ort), glatt(t.teilort), glatt(t.ort + t.teilort)].indexOf(ort) >= 0;
      });
    }
    return photonFragen(a.strasse + ' ' + a.nr + ', ' + a.ort, '', 15).then(function (liste) {
      var da = passende(liste);
      // Hausnummer unbekannt: dann wenigstens die Straße
      return da.length ? da : photonFragen(a.strasse + ', ' + a.ort, '', 15).then(passende);
    }).then(function (da) {
      var genau = da.filter(function (t) { return glatt(t.hausnummer) === glatt(a.nr); });
      var gut = (genau.length ? genau : da).map(function (t) { return [t.lat, t.lon]; });
      // Dieselbe Straße gibt es in zwei Teilorten: nicht raten
      if (!gut.length || gut.some(function (p) { return abstand(p, gut[0]) > 3000; })) return null;
      return { punkte: gut, genau: genau.length > 0 };
    });
  }
  // Verspricht den richtigen Punkt - oder null, wenn der gespeicherte stimmt
  // oder sich nichts sagen lässt. Geprüftes wird gemerkt, nicht neu gefragt.
  function punktPruefen(lat, lon, name) {
    var a = anschriftLesen(name), l = [];
    if (!a || !a.ort) return Promise.resolve(null);
    var marke = glatt(name) + '|' + lat.toFixed(4) + '|' + lon.toFixed(4);
    try { l = JSON.parse(geholt('geprueft', '[]')); } catch (e) {}
    if (l.indexOf(marke) >= 0) return Promise.resolve(null);
    return anschriftSuchen(a).then(function (f) {
      if (!f) return null;
      var weg = Math.min.apply(null, f.punkte.map(function (p) { return abstand(p, [lat, lon]); }));
      if (weg > (f.genau ? 1000 : 2000)) return f.punkte[0];
      merken('geprueft', JSON.stringify([marke].concat(l).slice(0, 20)));
      return null;
    });
  }
  function punktBerichtigen(name, alt, neu) {
    ['favoriten', 'ziele'].forEach(function (wo) {
      var l;
      try { l = JSON.parse(geholt(wo, '[]')); } catch (e) { return; }
      l.forEach(function (z) {
        if (z.n === name && abstand([z.lat, z.lon], alt) < 60) { z.lat = neu[0]; z.lon = neu[1]; }
      });
      merken(wo, JSON.stringify(l));
    });
  }
  // Beim Losfahren zu einem gespeicherten Ziel: die Route rechnet sofort, die
  // Prüfung läuft nebenher und lenkt um, wenn der Punkt falsch liegt.
  function zielPruefen(lat, lon, name) {
    punktPruefen(lat, lon, name).then(function (neu) {
      if (!neu) return;
      punktBerichtigen(name, [lat, lon], neu);
      if (!ziel || ziel[0] !== lat || ziel[1] !== lon) return;
      var satz = 'Das gespeicherte Ziel lag falsch. Ich fahre jetzt zur richtigen Adresse.';
      routeSatz = satz;
      zielSetzen(neu[0], neu[1], name);
      if (sprache) { letzterText = ''; sagen(satz); }
    }).catch(function () {});
  }
  // Kurz nach dem Start still alle gespeicherten Ziele durchgehen, einzeln
  // und mit Pause - Photon ist ein Dienst von Freiwilligen.
  function gespeichertePruefen() {
    var alle = favHolen();
    try { alle = alle.concat(JSON.parse(geholt('ziele', '[]'))); } catch (e) {}
    var geheilt = 0;
    alle.slice(0, 12).reduce(function (kette, z) {
      return kette.then(function () {
        if (!z || !anschriftLesen(z.n)) return;
        return punktPruefen(z.lat, z.lon, z.n).then(function (neu) {
          if (neu) { punktBerichtigen(z.n, [z.lat, z.lon], neu); geheilt++; }
          return new Promise(function (ok) { setTimeout(ok, 1200); });
        });
      });
    }, Promise.resolve()).then(function () {
      if (geheilt && !ziel) info(geheilt === 1 ? 'Ein gespeichertes Ziel lag falsch und ist berichtigt.'
                                               : geheilt + ' gespeicherte Ziele lagen falsch und sind berichtigt.');
    }).catch(function () {});
  }

  /* ------------------------------------------------------ Koordinaten als Ziel */
  // Angenommen werden "48.5216, 9.0576", "48,5216 9,0576", "N 48 31.3 E 9 3.5",
  // 48°31'17"N 9°03'27"E und ein kopierter Karten-Link (geo:, ?q=, /@48.5,9.0).
  function zahlVon(x) { return x == null ? 0 : parseFloat(String(x).replace(',', '.')); }
  function koordPruefen(lat, lon) {
    if (isNaN(lat) || isNaN(lon)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    if (!lat && !lon) return null;          // "0, 0" ist ein Tippfehler, kein Ziel
    return { lat: lat, lon: lon };
  }
  function koordLesen(text) {
    var t = (text || '').trim();
    if (!t) return null;
    // Kopierter Karten-Link: nur den Zahlenteil herausziehen
    var url = /(?:@|[?&](?:q|ll|mlat|daddr|destination)=|geo:)\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)/.exec(t);
    if (url) return koordPruefen(parseFloat(url[1]), parseFloat(url[2]));
    // Buchstaben ausser Himmelsrichtungen bedeuten: das ist ein Name.
    // Sonst wuerde "Bahnhofstrasse 48" als Koordinate gelesen.
    if (/[a-z\u00e4\u00f6\u00fc\u00df]/i.test(t.replace(/[nsewo]/gi, ''))) return null;
    // In Himmelsrichtungen und Zahlen zerlegen. Grad/Minuten/Sekunden kommen
    // mit und ohne Zeichen vor: 48\u00b031'17"N genauso wie N 48 31.3.
    var roh = t.match(/[nsewo]|-?\d{1,3}(?:[.,]\d+)?/gi) || [];
    var gruppen = [], cur = null;
    roh.forEach(function (tok) {
      if (/[nsewo]/i.test(tok)) {
        // Richtung hinter den Zahlen schliesst die Gruppe ab, davor eroeffnet sie
        if (cur && cur.nums.length) { if (!cur.r) cur.r = tok.toLowerCase(); cur = null; }
        else { cur = { r: tok.toLowerCase(), nums: [] }; gruppen.push(cur); }
      } else {
        if (!cur) { cur = { r: null, nums: [] }; gruppen.push(cur); }
        cur.nums.push(zahlVon(tok));
      }
    });
    function ausGruppe(g, welche) {
      var d = g.nums[welche] || 0, v;
      if (welche === 0 && g.nums.length > 1) {
        // eine Gruppe mit Richtung: Grad, Minuten, Sekunden
        v = Math.abs(d) + (g.nums[1] || 0) / 60 + (g.nums[2] || 0) / 3600;
      } else v = Math.abs(d);
      if (d < 0) v = -v;
      if (g.r === 's' || g.r === 'w') v = -Math.abs(v);
      return { wert: v,
               achse: (g.r === 'n' || g.r === 's') ? 'b' : (g.r ? 'l' : null) };
    }
    var komp = [];
    if (gruppen.length >= 2) {
      komp = [ausGruppe(gruppen[0], 0), ausGruppe(gruppen[1], 0)];
    } else if (gruppen.length === 1 && gruppen[0].nums.length >= 2) {
      // Keine Richtung dabei: zwei nackte Zahlen sind Breite und Laenge
      var g = gruppen[0];
      komp = [{ wert: g.nums[0], achse: null }, { wert: g.nums[1], achse: null }];
      if (g.r === 's' || g.r === 'w') komp[0].wert = -Math.abs(komp[0].wert);
      if (g.r) komp[0].achse = (g.r === 'n' || g.r === 's') ? 'b' : 'l';
    }
    if (komp.length < 2) return null;
    var a = komp[0], b = komp[1], lat, lon;
    if (a.achse === 'l' || b.achse === 'b') { lat = b.wert; lon = a.wert; }
    else { lat = a.wert; lon = b.wert; }
    // Ohne Richtung ist die Breite zuerst gemeint - ausser sie kann keine
    // Breite sein (> 90\u00b0), dann war es lon,lat wie bei GeoJSON.
    if (Math.abs(lat) > 90 && Math.abs(lon) <= 90) { var h = lat; lat = lon; lon = h; }
    return koordPruefen(lat, lon);
  }
  function koordText(k) {
    // Bewusst mit Punkt und ohne Komma: Zielnamen werden ueberall mit
    // split(',')[0] gekuerzt, ein deutsches Komma wuerde "48,5216" zu "48".
    return k.lat.toFixed(5) + ' \u00b7 ' + k.lon.toFixed(5);
  }

  // Favoriten, letzte Ziele und Koordinaten landen alle hier - je nachdem,
  // ob gerade ein Zwischenziel gesucht wird.
  function zielOderStopp(lat, lon, name) {
    $('vorschlaege').hidden = true;
    $('suche').blur();
    if (stoppmodus) {
      stoppmodus = false; knopfStand();
      stoppHinzufuegen(lat, lon, name);
      $('suche').value = zielName.split(',')[0];
    } else { zielSetzen(lat, lon, name); zielPruefen(lat, lon, name); }
  }

  function sucheAktivieren() {
    var feld = $('suche'), liste = $('vorschlaege');
    // Jede Eingabe zaehlt hoch. Eine Antwort, die zu einer aelteren Eingabe
    // gehoert (langsamer Funk, "Glob" kommt nach "Globus"), wird verworfen -
    // sonst ueberschrieb sie die Vorschlaege zum neuesten Text.
    var suchNr = 0;

    feld.addEventListener('input', function () {
      clearTimeout(vorschlagTimer);
      var nr = ++suchNr;
      $('suche-loeschen').hidden = !feld.value;
      hausnrSchliessen();
      var text = feld.value.trim();
      // Koordinaten brauchen keine Suche - sofort anbieten, ohne Verzoegerung
      var k = koordLesen(text);
      if (k) {
        liste.innerHTML = '';
        var z = listenZeile('📍', koordText(k), '',
                            standort ? wegText(abstand(standort, [k.lat, k.lon])) : '');
        z.onclick = function () { zielOderStopp(k.lat, k.lon, koordText(k)); };
        liste.appendChild(z);
        liste.hidden = false;
        return;
      }
      if (text.length < 3) { liste.hidden = true; return; }
      // Nominatim erlaubt höchstens eine Anfrage pro Sekunde - deshalb
      // Verzögerung und zusätzliche Mindestpause.
      vorschlagTimer = setTimeout(function () {
        var jetzt = Date.now();
        if (jetzt - letzteSuche < 350) return;
        letzteSuche = jetzt;
        suchen(text, nr, false);
      }, 600);
    });

    // Gesprochenes Ziel: nicht auf die Tipp-Pause warten, Text aufräumen und
    // sagen, was gerade passiert. "Nach Hause" fährt ohne Liste gleich los.
    sucheGesprochen = function (roh) {
      clearTimeout(vorschlagTimer);
      var fav = favAusSprache(roh);
      if (fav) {
        ++suchNr;
        info('Ziel: ' + fav.n);
        zielOderStopp(fav.lat, fav.lon, fav.n);
        return;
      }
      var text = sprachSaeubern(roh);
      feld.value = text;
      $('suche-loeschen').hidden = !text;
      if (text.length < 3) { info('Nicht verstanden – bitte noch einmal'); return; }
      var k = koordLesen(text);
      if (k) { feld.dispatchEvent(new Event('input')); return; }
      letzteSuche = Date.now();
      info('Suche „' + text + '“ …');
      suchen(text, ++suchNr, true);
    };

    function suchen(text, nr, gesprochen) {
      // ~70 km um den Standort. Bewusst als bbox, nicht als lat/lon-Wichtung.
      var umkreis = '';
      if (standort) {
        umkreis = '&bbox=' + (standort[1] - 0.9).toFixed(3) + ',' +
                             (standort[0] - 0.65).toFixed(3) + ',' +
                             (standort[1] + 0.9).toFixed(3) + ',' +
                             (standort[0] + 0.65).toFixed(3);
      }
      function photonBeide(t) {
        return Promise.all([
          umkreis ? photonFragen(t, umkreis, 20) : Promise.resolve([]),
          photonFragen(t, '', 7)
        ]).then(function (teile) { return mischen(teile[0], teile[1]); });
      }
      photonBeide(text).then(function (treffer) {
        // Die Spracherkennung trennt Namen gern ("Fress Napf", "Bau Haus").
        // Darauf findet die Suche in der Nähe nichts - höchstens einen
        // Zufallstreffer in Ungarn. Dann einmal zusammengeschrieben versuchen
        // und die nahen Treffer davon nach vorn stellen.
        var nahDabei = treffer.some(function (o) { return !standort || (o.weg && o.weg < 100000); });
        var w = text.split(/\s+/);
        if (nahDabei || nr !== suchNr || w.length < 2 || w.length > 3 || /\d/.test(text)) return treffer;
        return photonBeide(w[0] + w[1].toLowerCase() + (w[2] ? ' ' + w[2] : '')).then(function (zus) {
          return zus.concat(treffer).slice(0, 8);
        });
      }).then(function (treffer) {
        if (treffer.length) { zeigen(treffer); return; }
        // Photon stumm oder nichts gefunden: Nominatim als Rückfall
        return hol('https://nominatim.openstreetmap.org/search?format=json&limit=6&addressdetails=1' +
                   '&countrycodes=de,at,ch&q=' + encodeURIComponent(text), 8000)
          .then(function (r) { return r.json(); })
          .then(function (t) {
            zeigen(t.map(function (o) {
              var a = o.address || {};
              var ort = a.city || a.town || a.village || a.municipality || '';
              var str = a.road ? a.road + (a.house_number ? ' ' + a.house_number : '') : '';
              var titel = o.name || str || o.display_name.split(',')[0];
              var adr = [titel !== str ? str : '', [a.postcode, ort].filter(Boolean).join(' ')]
                        .filter(Boolean).join(', ');
              return { name: [titel, titel !== str ? str : '', ort].filter(Boolean).join(', '),
                       titel: titel, adresse: adr, symbol: ortSymbol(o.class, o.type),
                       lat: parseFloat(o.lat), lon: parseFloat(o.lon),
                       weg: standort ? abstand(standort, [parseFloat(o.lat), parseFloat(o.lon)]) : 0 };
            }));
          })
          .catch(function () { if (nr === suchNr) { liste.hidden = true; nichts(); } });
      });

      function nichts() {
        info(navigator.onLine === false ? 'Kein Netz – Suche nicht möglich'
                                        : 'Nichts gefunden für „' + text + '“');
      }

      // Nahe Treffer zuerst (nach Entfernung), ferne danach in Photons
      // eigener Reihenfolge. Doppelte fliegen über die Koordinate raus.
      function mischen(nah, fern) {
        nah.forEach(function (o) {
          o.weg = standort ? abstand(standort, [o.lat, o.lon]) : 0;
        });
        nah.sort(function (a, b) { return a.weg - b.weg; });
        var raus = [];
        nah.concat(fern).forEach(function (o) {
          if (o.weg == null && standort) o.weg = abstand(standort, [o.lat, o.lon]);
          // Derselbe Ort kommt mehrfach zurück ("Globus Baumarkt",
          // "Parkplatz Globus", "Rottenburg Globus-Baumarkt" liegen alle
          // auf demselben Gelände). Alles unter 80 m gilt als ein Ziel.
          var doppelt = raus.some(function (a) {
            return abstand([a.lat, a.lon], [o.lat, o.lon]) < 80;
          });
          if (!doppelt) raus.push(o);
        });
        // "Reutlingen" meint die Stadt - nicht den Mittelpunkt des Landkreises,
        // der naeher liegt und deshalb bisher ganz oben stand.
        var ohneGebiet = raus.filter(function (o) { return !o.gebiet; });
        if (ohneGebiet.length) raus = ohneGebiet;
        var q = text.toLowerCase(), stadt = -1;
        raus.forEach(function (o, i) {
          if (stadt < 0 && o.istOrt && (o.titel || '').toLowerCase() === q) stadt = i;
        });
        if (stadt > 0) raus.unshift(raus.splice(stadt, 1)[0]);
        return raus.slice(0, 8);
      }

      function zeigen(treffer) {
        if (nr !== suchNr) return;           // veraltete Antwort
        liste.innerHTML = '';
        if (!treffer.length) { liste.hidden = true; nichts(); return; }
        // Liste steht: Zielfeld nicht unter den Fingern wegblenden
        if (naviOffenBis !== Infinity) naviOffenBis = Math.max(naviOffenBis, Date.now() + 30000);
        treffer.forEach(function (o) {
          // Entfernung mit dazu: "Globus Baumarkt · 1,6 km" macht sofort
          // sichtbar, welcher der beiden gemeint ist.
          var z = listenZeile(o.symbol, o.titel || o.name, o.adresse || '',
                              o.weg ? wegText(o.weg) : '');
          if (o.nurStrasse) z.classList.add('weiter');
          z.onclick = function () {
            // Straße ohne Nummer: nach der Hausnummer fragen statt
            // blind den Straßenanfang anzufahren
            if (o.nurStrasse && !stoppmodus) { hausnrFragen(o); return; }
            liste.hidden = true; feld.blur();
            if (stoppmodus) {
              stoppmodus = false; knopfStand();
              stoppHinzufuegen(o.lat, o.lon, o.name.split(',')[0]);
              feld.value = zielName.split(',')[0];
              naviModusPruefen();
            } else {
              zielSetzen(o.lat, o.lon, o.name);
            }
          };
          liste.appendChild(z);
        });
        liste.hidden = false;
        if (gesprochen) {
          info(treffer.length === 1 ? 'Ein Treffer – antippen zum Losfahren'
                                    : treffer.length + ' Treffer – antippen zum Losfahren');
        }
      }
    }

    // Leeres Feld antippen zeigt erst die Favoriten, dann die letzten Ziele -
    // die meisten Fahrten gehen immer wieder an dieselben Orte.
    feld.addEventListener('focus', function () {
      hausnrSchliessen(); favSchliessen();
      if (feld.value.trim()) return;
      var favs = favHolen(), alte = [];
      try { alte = JSON.parse(geholt('ziele', '[]')); } catch (e) {}
      liste.innerHTML = '';

      favs.forEach(function (f) {
        zeile(favSymbol(f.n), f.n, [f.lat, f.lon],
              function () { zielOderStopp(f.lat, f.lon, f.n); }, f);
      });
      // Was schon Favorit ist, nicht noch einmal als "letztes Ziel"
      alte.filter(function (z) {
        return !favs.some(function (f) {
          return abstand([f.lat, f.lon], [z.lat, z.lon]) < 120;
        });
      }).forEach(function (z) {
        zeile('↺', z.n, [z.lat, z.lon],
              function () { zielOderStopp(z.lat, z.lon, z.n); }, null);
      });
      // Neuen Favoriten anlegen: aus dem laufenden Ziel oder vom Standort aus -
      // vor der eigenen Haustuer ist das bequemer als die Adresse zu tippen.
      if (ziel) {
        zeile('⭐', 'Ziel als Favorit speichern', null, function () {
          favFragen(ziel[0], ziel[1], (zielName || '').split(',')[0],
                    zielName || 'Ziel');
        }, null);
      } else if (standort) {
        zeile('⭐', 'Hier als Favorit speichern', null, function () {
          favFragen(standort[0], standort[1], '', 'aktueller Standort');
        }, null);
      }
      liste.hidden = !liste.children.length;

      function zeile(symbol, name, ort, tun, fav) {
        var t = fav ? { titel: name, adresse: '' } : nameTeile(name);
        var d = listenZeile(symbol, t.titel, t.adresse,
                            ort && standort ? wegText(abstand(standort, ort)) : '');
        d.onclick = tun;
        if (fav) {
          var x = document.createElement('span');
          x.className = 'fav-weg';
          x.textContent = '✕';
          x.onclick = function (e) {
            e.stopPropagation();
            favSichern(favHolen().filter(function (g) { return g.n !== fav.n; }));
            d.remove();
            info('Favorit „' + fav.n + '“ gelöscht');
            if (!liste.children.length) liste.hidden = true;
          };
          d.appendChild(x);
        }
        liste.appendChild(d);
      }
    });

    feld.addEventListener('blur', function () {
      setTimeout(function () { liste.hidden = true; }, 250);
    });
    $('suche-loeschen').onclick = zielLoeschen;
    hausnrAktivieren();
    favAktivieren();
    spracheEingabeAktivieren();
  }

  /* ------------------------------------------------------------ Hausnummer */
  // Eine Straße als Ziel landet am Straßenanfang - bei der Archivstraße sind
  // das schnell 600 m Fußweg. Deshalb: Straße antippen, Nummer eintragen.
  var hausnrOrt = null;
  function hausnrFragen(o) {
    hausnrOrt = o;
    $('vorschlaege').hidden = true;
    $('hausnr-wo').textContent = (o.strassenname || o.name.split(',')[0]) +
                                 (o.ort ? ', ' + o.ort : '');
    $('hausnr').hidden = false;
    var f = $('hausnr-feld');
    f.value = '';
    f.focus();
  }
  function hausnrSchliessen() {
    hausnrOrt = null;
    $('hausnr').hidden = true;
  }
  function hausnrAktivieren() {
    var f = $('hausnr-feld');
    $('hausnr-ohne').onclick = function () {
      var o = hausnrOrt;
      hausnrSchliessen();
      if (o) { $('suche').blur(); zielSetzen(o.lat, o.lon, o.name); }
    };
    $('hausnr-los').onclick = hausnrSuchen;
    f.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); hausnrSuchen(); }
    });
  }
  function hausnrSuchen() {
    var o = hausnrOrt, nr = $('hausnr-feld').value.trim();
    if (!o) return;
    if (!nr) { $('hausnr-ohne').onclick(); return; }
    var strasse = o.strassenname || o.name.split(',')[0];
    // Eng um die gefundene Straße suchen (~5 km), sonst kommt die
    // gleichnamige Straße in Bern zurück - genau das passierte bei
    // "Archivstrasse 3" im Test.
    var box = '&bbox=' + (o.lon - 0.07).toFixed(3) + ',' + (o.lat - 0.05).toFixed(3) + ',' +
                         (o.lon + 0.07).toFixed(3) + ',' + (o.lat + 0.05).toFixed(3);
    info('Suche ' + strasse + ' ' + nr + ' …');
    photonFragen(strasse + ' ' + nr + (o.ort ? ', ' + o.ort : ''), box)
      .then(function (treffer) {
        // Nur Treffer, die wirklich eine Hausnummer tragen
        var passend = treffer.filter(function (t) { return !t.nurStrasse; });
        // Erst genau dieses Haus, sonst ein Haus derselben Straße. Früher galt
        // der erste Treffer - das konnte auch ein Haus in der Nachbarstraße sein.
        var gleiche = passend.filter(function (t) { return glatt(t.strassenname) === glatt(strasse); });
        var ziel1 = gleiche.filter(function (t) { return glatt(t.hausnummer) === glatt(nr); })[0] ||
                    gleiche[0] || null;
        hausnrSchliessen();
        $('suche').blur();
        if (ziel1) {
          var name = strasse + ' ' + nr + (o.ort ? ', ' + o.ort : '');
          $('suche').value = name;
          zielSetzen(ziel1.lat, ziel1.lon, name);
        } else {
          info('Hausnummer ' + nr + ' nicht gefunden – Straße gesetzt');
          zielSetzen(o.lat, o.lon, o.name);
        }
      });
  }

  /* --------------------------------------------------------- Ziel ansagen */
  // Tippen im Auto ist nichts. Safari kann seit iOS 14.5 Spracherkennung;
  // wo sie fehlt (Firefox), verschwindet der Knopf einfach.

  /* -------------------------------------------------------------- Favoriten */
  // Immer gleiche Ziele (Zuhause, Arbeit) sollen einen Tipp kosten, nicht eine
  // Suche. Sie liegen in localStorage und bewusst NICHT im Code: das Repo ist
  // oeffentlich, Florians Privatadresse gehoert nicht hinein.
  function favHolen() {
    try {
      var l = JSON.parse(geholt('favoriten', '[]'));
      return Array.isArray(l) ? l.filter(function (f) {
        return f && f.n && typeof f.lat === 'number' && typeof f.lon === 'number';
      }) : [];
    } catch (e) { return []; }
  }
  function favSichern(l) { merken('favoriten', JSON.stringify(l.slice(0, 12))); }
  function favSymbol(n) {
    var t = (n || '').toLowerCase();
    if (/zuhaus|daheim|heim|haus/.test(t)) return '\ud83c\udfe0';
    if (/arbeit|b\u00fcro|buero|job|werk/.test(t)) return '\ud83d\udcbc';
    if (/mama|papa|eltern|oma|opa/.test(t)) return '\u2764\ufe0f';
    return '\u2b50';
  }
  var favOrt = null;
  function favFragen(lat, lon, name, was) {
    favOrt = { lat: lat, lon: lon, hier: was === 'aktueller Standort' };
    $('vorschlaege').hidden = true;
    hausnrSchliessen();
    $('fav-wo').textContent = was;
    $('fav').hidden = false;
    var f = $('fav-feld');
    f.value = name || '';
    f.focus();
    f.select();
  }
  function favSchliessen() {
    favOrt = null;
    var e = $('fav');
    if (e) e.hidden = true;
  }
  function favSpeichern() {
    var o = favOrt, n = $('fav-feld').value.trim();
    if (!o) return;
    if (!n) { $('fav-feld').focus(); return; }
    var l = favHolen().filter(function (f) { return f.n !== n; });
    l.unshift({ n: n, lat: o.lat, lon: o.lon });
    favSichern(l);
    favSchliessen();
    $('suche').blur();
    info('Favorit \u201e' + n + '\u201c gespeichert');
    // Anschrift eingetippt, aber gespeichert ist der Standort: die Anschrift gilt
    var a = o.hier && anschriftLesen(n);
    if (!a) return;
    var offen = 'Gespeichert ist dein aktueller Standort, nicht die Adresse. Für die Adresse erst das Ziel suchen, dann speichern.';
    if (!a.ort) { info(offen); return; }
    anschriftSuchen(a).then(function (f) {
      if (!f) { info(offen); return; }
      var weg = Math.min.apply(null, f.punkte.map(function (p) { return abstand(p, [o.lat, o.lon]); }));
      if (weg <= (f.genau ? 300 : 2000)) return;
      punktBerichtigen(n, [o.lat, o.lon], f.punkte[0]);
      info('Favorit \u201e' + n + '\u201c gespeichert \u2013 an der Adresse, nicht an deinem Standort');
    });
  }
  function favAktivieren() {
    $('fav-weg').onclick = favSchliessen;
    $('fav-los').onclick = favSpeichern;
    $('fav-feld').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); favSpeichern(); }
    });
  }

  function spracheEingabeAktivieren() {
    var Erk = window.SpeechRecognition || window.webkitSpeechRecognition;
    var k = $('suche-sprechen'), feld = $('suche');
    // WKWebView (App "Werkstatt", fremde Browser auf iOS) LEGT
    // webkitSpeechRecognition an, laesst es aber nicht laufen: kein
    // Erlaubnis-Dialog, kein Ergebnis, kein Fehler. Merkmalserkennung allein
    // ergibt dort also einen toten Knopf. Nur Safari und das Home-Symbol
    // koennen die Erkennung wirklich.
    // In der Werkstatt-App hoert seit 09.10.2026 die App selbst zu
    // (funkNativ.diktat). Ohne beides bleibt das Diktat der iPhone-Tastatur -
    // deshalb Feld anfassen und darauf hinweisen.
    function tastaturWeg() {
      laeuft = false;
      k.classList.remove('hoert');
      feld.placeholder = 'Ziel eingeben';
      feld.focus();
      info('Diktat: Mikrofon auf der iPhone-Tastatur antippen');
    }
    var erk = null, laeuft = false, wache = null;

    // In der App "Werkstatt" hoert die App selbst zu (Diktat.swift) und
    // schickt den Text laufend herueber - dasselbe Verhalten wie unten,
    // nur ohne Web-Erkennung.
    var nativDiktat = window.funkNativ && window.funkNativ.diktat;
    if (nativDiktat) {
      k.onclick = function () {
        if (laeuft) { nativDiktat.stop().catch(function () {}); return; }
        schweigen();
        laeuft = true;
        naviOffenBis = Math.max(naviOffenBis, Date.now() + 60000);
        k.classList.add('hoert');
        feld.placeholder = 'Sprich das Ziel …';
        nativDiktat.start({
          text: function (t, fertig) {
            feld.value = t;
            $('suche-loeschen').hidden = !t;
            if (!fertig) return;
            nativFertig();
            if (t) sucheGesprochen(t);
          },
          fehler: function (grund, code) {
            nativFertig();
            if (grund === 'nichts') info('Nichts gehört');
            else if (grund === 'netz') info('Kein Netz für die Spracherkennung');
            else {
              // Sonst stuende man vor einem stummen Knopf: sagen, was los ist,
              // und die Tastatur aufmachen. Der Apple-Code hilft beim Suchen.
              info('Spracherkennung klemmt' + (code ? ' (' + code + ')' : '') + ' – bitte tippen');
              tastaturWeg();
            }
          },
          hinweis: function (was) { if (was === 'offline') info('Ohne Netz erkannt – bitte deutlich sprechen'); }
        }).catch(function () { nativFertig(); tastaturWeg(); });
      };
      return;
    }
    function nativFertig() {
      laeuft = false;
      k.classList.remove('hoert');
      feld.placeholder = 'Ziel eingeben';
    }

    // Alte App-Fassungen haben funkNativ, aber noch kein diktat: dort bleibt
    // es bei der Tastatur, denn die Web-Erkennung ist in WKWebView tot.
    if (!Erk || window.funkNativ) { k.onclick = tastaturWeg; return; }
    k.onclick = function () {
      if (laeuft) { try { erk.stop(); } catch (e) {} return; }
      // Sonst diktiert die App ihre eigene Ansage mit
      if (window.speechSynthesis) window.speechSynthesis.cancel();
      erk = new Erk();
      erk.lang = 'de-DE';
      erk.interimResults = true;
      erk.continuous = false;
      erk.maxAlternatives = 1;
      erk.onstart = function () {
        laeuft = true;
        naviOffenBis = Math.max(naviOffenBis, Date.now() + 60000);
        clearTimeout(wache);
        k.classList.add('hoert');
        feld.placeholder = 'Sprich das Ziel …';
      };
      erk.onresult = function (e) {
        var t = '';
        for (var i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
        feld.value = t;
        $('suche-loeschen').hidden = !t;
        // Erst beim fertigen Satz suchen, nicht bei jedem Zwischenstand
        if (e.results[e.results.length - 1].isFinal) sucheGesprochen(t);
      };
      erk.onerror = function (e) {
        clearTimeout(wache);
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') tastaturWeg();
        else if (e.error === 'no-speech') info('Nichts gehört');
      };
      erk.onend = function () {
        laeuft = false;
        clearTimeout(wache);
        k.classList.remove('hoert');
        feld.placeholder = 'Ziel eingeben';
      };
      // Startet die Erkennung gar nicht (stumm verweigert), nach zwei
      // Sekunden auf das Tastatur-Diktat umlenken statt nichts zu tun.
      clearTimeout(wache);
      wache = setTimeout(function () {
        if (laeuft) return;
        try { erk.abort(); } catch (e) {}
        tastaturWeg();
      }, 2000);
      try { erk.start(); } catch (e) { tastaturWeg(); }
    };
  }

  /* ----------------------------------------------------------------- Knöpfe */
  function schalter(id, an) { $(id).classList.toggle('an', !!an); }
  function knopfStand() {
    $('k-stopp').classList.toggle('warn', stoppmodus);
    $('s-stau').classList.toggle('warn', staumodus);
  }
  function folgenSetzen(an) {
    folgen = an;
    folgenKnopf();
    // Jedes Abschalten zaehlt als Beruehrung - die Wache wartet dann erst
    // WIEDER_FOLGEN ab, bevor sie von selbst einrastet
    if (!an) kartenBeruehrt = Date.now();
    fahrmodusAnwenden();
    if (an && standort) {
      zoomStufe = 0;                      // Tempozoom wieder anwenden
      var hier = standortGezeigt || standort;
      if (fahrmodus && kurs !== null) folgeAnsicht(hier);
      else karte.easeTo({ center: m(hier), zoom: Math.max(karte.getZoom(), 16) });
    }
  }
  // Der Knopf zeigt den Zustand mit Wort UND Farbe: blau "Folgt ✓" oder
  // orange "Folgen ◎" - bisher war nur das Blau weg, das sah man im Auto nicht.
  function folgenKnopf() {
    var k = $('k-folgen');
    k.classList.toggle('an', folgen);
    k.classList.toggle('los', !folgen);
    k.title = folgen ? 'Karte folgt dem Standort' : 'Zurück zum Standort';
  }
  function sheetZeigen(an) {
    $('sheet').hidden = !an;
    $('blende').hidden = !an;
  }

  function knoepfeAktivieren() {
    // Tippen rastet IMMER ein, schaltet nie ab (abschalten tut das
    // Verschieben der Karte). Als Umschalter schaltete das zweite Tippen
    // ("folgt der nicht?") das Folgen gerade aus. Haengt das GPS, wird die
    // Abfrage gleich mit neu gestartet.
    $('k-folgen').onclick = function () {
      ruheEnde();
      if (angebot) { angebot.folgte = true; angebotZu(); } else folgenSetzen(true);
      if (Date.now() - letzteMeldung > 5000 && Date.now() - gpsNeustart > 3000) standortStarten();
    };

    $('k-sprache').onclick = function () {
      sprache = !sprache;
      schalter('k-sprache', sprache);
      merken('sprache', sprache ? '1' : '0');
      if (sprache) {
        // Die erste Ausgabe muss aus einer Nutzergeste kommen, sonst blockt iOS.
        letzterText = ''; sagen('Ansage an');
      } else schweigen();
      naviMelden();
    };

    $('k-stopp').onclick = function () {
      sheetZeigen(false);
      stoppmodus = !stoppmodus; staumodus = false; knopfStand();
      info(stoppmodus ? 'Zwischenziel: auf die Karte tippen oder eintippen' : 'Abgebrochen');
      if (stoppmodus) $('suche').value = '';
      else if (ziel) $('suche').value = zielName.split(',')[0];
      naviModusPruefen();
    };

    // Anderes Ziel: Zielfeld zurueckholen, Favoriten und letzte Ziele zeigen.
    // Die laufende Fahrt bleibt, bis wirklich etwas Neues gewaehlt ist.
    $('s-ziel').onclick = function () {
      sheetZeigen(false);
      stoppmodus = false; staumodus = false; knopfStand();
      naviOffenBis = Infinity;
      naviModusPruefen();
      var f = $('suche');
      f.value = ''; $('suche-loeschen').hidden = true;
      f.focus();
      // Kommt der Fokus nicht an (Fenster im Hintergrund), die Liste trotzdem zeigen
      if ($('vorschlaege').hidden) f.dispatchEvent(new Event('focus'));
    };
    $('s-ende').onclick = function () {
      sheetZeigen(false);
      fahrtBeenden();
    };
    $('k-ende').onclick = function () { fahrtBeenden(); };
    $('k-routen').onclick = routenAuswahl;

    $('stoerfahne').onclick = stoerungZeigen;
    $('k-stau').onclick = ausweichen;

    // Unten unter Mehr: welche Fassung läuft (und welcher Bau der Werkstatt-App)
    $('s-stand').textContent = 'Staufunk ' + STAND +
      (window.funkNativ && window.funkNativ.stand ? ' · Werkstatt-App ' + window.funkNativ.stand : '') +
      (uhrDa ? ' · Uhr-Brücke' : '');

    // Hintergrund-Protokoll der App "Werkstatt" (NaviProtokoll.swift):
    // zeigen und gleich kopieren, damit man es weitergeben kann
    $('s-protokoll-teil').hidden = !(naviNativ && window.funkNativ.navi.protokoll);
    $('s-protokoll').onclick = function () {
      var knopf = this, pre = $('s-protokoll-text');
      window.funkNativ.navi.protokoll().then(function (t) {
        pre.hidden = false;
        pre.textContent = t || '(noch leer – die App schreibt hinein, sobald eine Fahrt läuft)';
        pre.scrollTop = pre.scrollHeight;
        if (t && navigator.clipboard) navigator.clipboard.writeText(t).then(function () {
          knopf.textContent = '📋 kopiert – z. B. in WhatsApp an Claude einfügen';
        }, function () {});
      }, function () { pre.hidden = false; pre.textContent = 'Protokoll nicht lesbar'; });
    };

    // Navigationsmodus: ein Tipp auf die Ankunftszeile holt Zielfeld und
    // Vorschlaege kurz zurueck (noch ein Tipp blendet sie wieder aus);
    // waehrend man tippt, bleiben sie da.
    $('status').onclick = function () {
      if (!naviModus) return;
      naviOffenBis = document.body.classList.contains('navi') ? Date.now() + NAVI_OFFEN : 0;
      naviModusPruefen();
    };
    $('suche').addEventListener('focus', function () { if (naviModus) { naviOffenBis = Infinity; naviModusPruefen(); } });
    $('suche').addEventListener('blur', function () {
      if (naviOffenBis === Infinity) { naviOffenBis = Date.now() + NAVI_OFFEN; naviModusPruefen(); }
      // Nichts Neues gewaehlt: das laufende Ziel steht wieder im Feld
      setTimeout(function () {
        var f = $('suche');
        if (ziel && !stoppmodus && !f.value.trim() && document.activeElement !== f) {
          f.value = zielName.split(',')[0]; $('suche-loeschen').hidden = false;
        }
      }, 400);
    });

    $('k-uebersicht').onclick = function () {
      if (angebot) { angebotZu(); info('Deine Route bleibt'); return; }
      if (routePunkte.length) {
        folgenSetzen(false);
        // In der Übersicht will man vergleichen und waehlen. Liegt nur noch
        // ein Weg vor (waehrend der Fahrt wird gespart), die anderen vom
        // aktuellen Standort aus nachholen - wie mit „Andere Route“.
        if (varianten.length < 2 && ziel) routenAuswahl();
        var b = new maplibregl.LngLatBounds();
        routePunkte.forEach(function (p) { b.extend(m(p)); });
        sperren.forEach(function (sp) { b.extend(m(sp.ort)); });
        karte.fitBounds(b, { padding: 60, bearing: 0, pitch: 0, duration: 700 });
      } else if (standort) {
        karte.easeTo({ center: m(standort), zoom: 15 });
      }
    };

    $('k-mehr').onclick = function () { sheetZeigen(true); };
    $('s-zu').onclick = function () { sheetZeigen(false); };
    $('blende').onclick = function () { sheetZeigen(false); };

    $('s-nacht').onclick = function () {
      nachtWahl = { auto: 'an', an: 'aus', aus: 'auto' }[nachtWahl];
      merken('nacht', nachtWahl);
      nachtKnopf();
      nachtPruefen();
    };

    $('s-blitzer').onclick = function () {
      blitzWarnen = !blitzWarnen;
      $('s-blitzer').textContent = blitzWarnen ? 'an' : 'aus';
      schalter('s-blitzer', blitzWarnen);
      merken('blitzer', blitzWarnen ? '1' : '0');
      blitzerZeichnen();
      if (!blitzWarnen) $('blitzfahne').hidden = true;
      naviMelden();
    };

    $('s-uhr').onclick = function () {
      uhrAn = !uhrAn;
      $('s-uhr').textContent = uhrAn ? 'an' : 'aus';
      schalter('s-uhr', uhrAn);
      merken('uhr', uhrAn ? '1' : '0');
      if (!uhrAn) uhrEnde();
      naviMelden();
    };

    $('s-musik').onclick = function () {
      musikWeiter = !musikWeiter;
      $('s-musik').textContent = musikWeiter ? 'an' : 'aus';
      schalter('s-musik', musikWeiter);
      merken('musik', musikWeiter ? '1' : '0');
      tonSitzung();
    };

    $('s-modus').onclick = function () {
      modus = modus === 'auto' ? 'rad' : 'auto';
      $('s-modus').textContent = modus === 'auto' ? '🚗 Auto' : '🚲 Rad';
    schalter('s-feldwege', feldwegeFrei); $('s-feldwege').textContent = feldwegeFrei ? 'an' : 'aus';
    schalter('s-schotter', schotterOk);   $('s-schotter').textContent = schotterOk ? 'an' : 'aus';
      merken('modus', modus);
      if (modus === 'rad') { sperrenLeeren('autobahn'); sperrenLeeren('tomtom'); sperrenLeeren('tic'); hindernisse = []; hindernisseZeichnen(); }
      blitzerZeichnen();
      radwegeAnzeigen();
      variantenWunsch = null; wunschFest = null;   // Marken heissen im Auto- und Radmodus anders
      if (ziel) route();
      info(modus === 'rad' ? 'Fahrradmodus – grün Radweg, ocker Feldweg, rot fürs Rad gesperrt'
                           : 'Automodus');
    };

    $('s-feldwege').onclick = function () {
      feldwegeFrei = !feldwegeFrei;
      $('s-feldwege').textContent = feldwegeFrei ? 'an' : 'aus';
      schalter('s-feldwege', feldwegeFrei);
      merken('feldwege', feldwegeFrei ? '1' : '0');
      if (ziel) route();
    };
    $('s-schotter').onclick = function () {
      schotterOk = !schotterOk;
      $('s-schotter').textContent = schotterOk ? 'an' : 'aus';
      schalter('s-schotter', schotterOk);
      merken('schotter', schotterOk ? '1' : '0');
      if (ziel) route();
    };

    $('s-verkehrkarte').onclick = function () {
      verkehrKarteAn = !verkehrKarteAn;
      $('s-verkehrkarte').textContent = verkehrKarteAn ? 'an' : 'aus';
      schalter('s-verkehrkarte', verkehrKarteAn);
      merken('verkehrkarte', verkehrKarteAn ? '1' : '0');
      // Ebenen einmal neu aufbauen
      if (karte.getLayer('tt-verkehr')) { karte.removeLayer('tt-verkehr'); karte.removeSource('tt-verkehr'); }
      if (verkehrKarteAn && tomtomKey) {
        var q = karte.getSource('routen');
        if (q) { karte.removeLayer('sperr-rand'); karte.removeLayer('sperr-flaeche');
                 karte.removeLayer('route-haupt'); karte.removeLayer('route-rand');
                 karte.removeLayer('route-neben');
                 karte.removeSource('routen'); karte.removeSource('sperrzonen'); }
        ebenenAnlegen();
      }
    };

    $('s-verkehr').onclick = function () {
      verkehrAn = !verkehrAn;
      $('s-verkehr').textContent = verkehrAn ? 'an' : 'aus';
      schalter('s-verkehr', verkehrAn);
      merken('verkehr', verkehrAn ? '1' : '0');
      if (verkehrAn) verkehrPruefen(false);
      else { sperrenLeeren('autobahn'); sperrenLeeren('tomtom'); sperrenLeeren('tic'); if (ziel) route(); }
    };

    $('s-stadt').onchange = function () {
      stadtmodus = this.value;
      merken('stadt', stadtmodus);
      if (ziel) route();
    };

    $('s-schwelle').onchange = function () {
      schwelle = parseInt(this.value, 10) || 0;      // 0 = automatisch
      merken('schwelle', schwelle);
      // Gewichte der laufenden Sperren bleiben, aber neu geprüft wird sofort.
      if (verkehrAn) verkehrPruefen(false);
    };

    $('s-tomtom').onchange = function () {
      var eigener = this.value.trim();
      merken('tomtom', eigener);
      tomtomKey = eigener || TOMTOM_STANDARD;
      $('s-tomtom-hinweis').textContent = eigener
        ? 'Eigener Schlüssel hinterlegt.'
        : 'Eingebauter Schlüssel aktiv.';
      if (verkehrAn) verkehrPruefen(false);
    };

    $('k-verkehr').onclick = function () {
      sheetZeigen(false);
      if (!ziel) { info('Erst ein Ziel setzen'); return; }
      verkehrPruefen(false);
    };

    $('s-stau').onclick = function () {
      staumodus = !staumodus; stoppmodus = false; knopfStand();
      sheetZeigen(false);
      info(staumodus ? 'Auf den Stau tippen – die Route weicht dann aus' : 'Abgebrochen');
    };

    $('s-leeren').onclick = function () {
      stopps = []; stoppMarkenZeichnen(); stoppListeZeichnen();
      fahrtMerken();
      sperrenLeeren();
      sheetZeigen(false);
      info('Zwischenziele und Sperren gelöscht');
      if (ziel) route();
    };
  }

  /* ------------------------------------------------------------ Wach halten */
  var wachSperre = null;
  function wachHolen() {
    if (ruhe || wachSperre || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(function (l) {
      if (ruhe) { l.release().catch(function () {}); return; }
      wachSperre = l;
      l.addEventListener('release', function () { if (wachSperre === l) wachSperre = null; });
    }).catch(function () {});
  }
  function wachLassen() {
    if (wachSperre) wachSperre.release().catch(function () {});
    wachSperre = null;
  }
  function wachHalten() {
    wachHolen();
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      wachHolen();
      standPruefen();
    });
    setTimeout(standPruefen, 4000);
    // iOS gibt die Sprachausgabe erst frei, wenn ein speak() direkt aus
    // einer Beruehrung kommt (touchend zaehlt, pointerdown nicht). Sonst
    // bleibt das Navi nach dem Start stumm - die erste Ansage kommt ja aus
    // dem GPS, nicht aus einem Tippen. Also beim ersten Tippen einmal leer
    // sprechen.
    var stimmeFrei = false;
    ['pointerdown', 'touchend'].forEach(function (t) {
      document.addEventListener(t, function () {
        wachHolen();
        if (t === 'touchend' && !stimmeFrei && 'speechSynthesis' in window) {
          stimmeFrei = true;
          tonSitzung();     // auch die Freigabe darf Spotify nicht anhalten
          try { window.speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch (e) {}
        }
      }, { passive: true });
    });
  }

  /* ------------------------------------------------------------------ Start */
  function start() {
    if (naviNativ && window.__funk) window.__funk.an('navi.stand', naviStand);
    // Bis v60 stand hier '1' oder '0'; '0' war nur die Vorgabe, nie ein Wunsch
    nachtWahl   = geholt('nacht', 'auto');
    nachtWahl   = nachtWahl === '1' ? 'an' : /^(an|aus)$/.test(nachtWahl) ? nachtWahl : 'auto';
    nacht       = nachtSoll();
    themaSetzen();
    blitzWarnen = geholt('blitzer', '1') === '1';
    verkehrAn   = geholt('verkehr', '1') === '1';
    verkehrKarteAn = geholt('verkehrkarte', '1') === '1';
    modus = geholt('modus', 'auto');
    feldwegeFrei = geholt('feldwege', '0') === '1';
    schotterOk   = geholt('schotter', '0') === '1';
    sprache     = geholt('sprache', '0') === '1';
    musikWeiter = geholt('musik', '1') === '1';
    uhrAn       = geholt('uhr', '1') === '1';
    // Vor jeder moeglichen Ausgabe - die erste Ansage darf Spotify schon
    // nicht anhalten
    tonSitzung();
    schwelle    = parseInt(geholt('schwelle', '0'), 10) || 0;
    stadtmodus  = geholt('stadt', 'auto');
    tomtomKey   = geholt('tomtom', '');

    // Schluessel-Uebergabe per Adresse (?key=...) geht vor dem gespeicherten;
    // fehlt beides, greift der eingebaute Standard. Die Adresszeile wird nur
    // im Browser aufgeraeumt - die Homescreen-App behaelt ihre Start-URL
    // (dort sieht sie niemand, und sie ueberlebt jeden Speicherverlust).
    var km = location.search.match(/[?&]key=([A-Za-z0-9_-]{16,})/);
    if (km) {
      tomtomKey = km[1];
      merken('tomtom', tomtomKey);
      var standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
      if (!standalone) try { history.replaceState(null, '', location.pathname); } catch (e) {}
    }
    if (!tomtomKey) tomtomKey = TOMTOM_STANDARD;

    // iOS darf die Daten nicht nach 7 Tagen Safari-Inaktivitaet wegwerfen
    try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}

    kartenAufbau();
    folgenKnopf();
    bannerHoeheMelden();
    schalter('k-sprache', sprache);
    nachtKnopf(); stauKnopf();
    setInterval(nachtPruefen, 60000);
    setTimeout(gespeichertePruefen, 8000);
    schalter('s-blitzer', blitzWarnen); $('s-blitzer').textContent = blitzWarnen ? 'an' : 'aus';
    schalter('s-musik', musikWeiter);   $('s-musik').textContent = musikWeiter ? 'an' : 'aus';
    // Nur in der iPhone-App mit Uhr-Bruecke (Funkzentrale, Werkstatt) gibt es den Schalter
    $('s-uhr-reihe').hidden = !uhrDa; $('s-uhr-hinweis').hidden = !uhrDa;
    schalter('s-uhr', uhrAn);           $('s-uhr').textContent = uhrAn ? 'an' : 'aus';
    // Aeltere iPhones (vor iOS 16.4) kennen die Audio Session API nicht -
    // dort wirkt der Schalter nicht, und das soll man auch sehen
    if (!navigator.audioSession) $('s-musik-hinweis').textContent =
      'Dieses Gerät unterstützt das nicht (erst ab iOS 16.4) – der Schalter wirkt hier nicht.';
    schalter('s-verkehr', verkehrAn);  $('s-verkehr').textContent = verkehrAn ? 'an' : 'aus';
    schalter('s-verkehrkarte', verkehrKarteAn); $('s-verkehrkarte').textContent = verkehrKarteAn ? 'an' : 'aus';
    $('s-modus').textContent = modus === 'auto' ? '🚗 Auto' : '🚲 Rad';
    schalter('s-feldwege', feldwegeFrei); $('s-feldwege').textContent = feldwegeFrei ? 'an' : 'aus';
    schalter('s-schotter', schotterOk);   $('s-schotter').textContent = schotterOk ? 'an' : 'aus';
    $('s-schwelle').value = String(schwelle);
    $('s-stadt').value = stadtmodus;
    $('s-tomtom').value = geholt('tomtom', '');
    if (tomtomKey) $('s-tomtom-hinweis').textContent = geholt('tomtom', '')
      ? 'Eigener Schlüssel hinterlegt – Staus werden auch in der Stadt erkannt.'
      : 'Eingebauter Schlüssel aktiv – Stadtverkehr funktioniert ohne Zutun. '
        + 'Ein eigener Schlüssel hier drin geht vor.';

    sucheAktivieren();
    knoepfeAktivieren();
    fahrtHolen();
    standortStarten();
    setInterval(gpsWache, 2000);
    // Zurueck in der App (nach Spotify, Bildschirmsperre): kam seit ein paar
    // Sekunden nichts mehr, die Positionsabfrage gleich neu starten, statt
    // auf die Wache zu warten
    function zurueck() {
      if (document.visibilityState !== 'visible') return;
      if (ruhe) ruheEnde();
      else if (letzteMeldung && Date.now() - letzteMeldung > 3000) standortStarten();
    }
    document.addEventListener('visibilitychange', zurueck);
    window.addEventListener('pageshow', zurueck);
    wachHalten();
    profilBesorgen(false);
    verkehrTaktStarten();
    info('Ziel eingeben oder lange auf die Karte drücken');

    // Griff nach innen für den Prüfstand (pruefung.html). Ein Navi lässt sich
    // am Schreibtisch sonst nicht testen, weil ohne Bewegung nichts passiert.
    window._navi = {
      karte: function () { return karte; },
      route: function () { return routePunkte; },
      hinweise: function () { return hinweise; },
      standort: function () { return standort; },
      sperren: function () { return sperren; },
      blitzer: function () { return blitzer; },
      hindernisse: function () { return hindernisse; },
      // Baustelle/Hindernis unterschieben (wie blitzSetzen)
      hindernisSetzen: function (lat, lon, art, kurs) {
        hindernisse = [{ ort: [lat, lon], art: art || 'baustelle', kurs: kurs == null ? null : kurs, text: 'Prüfstand' }];
        hindernisseZeichnen();
      },
      refs: function () { return routeRefs; },
      varianten: function () { return varianten; },
      verkehrPruefen: verkehrPruefen,
      zielSetzen: zielSetzen,
      // Gesprochenes Ziel wie vom Mikrofon (Text aufraeumen, suchen)
      sprechen: function (t) { return sucheGesprochen(t); },
      sprachSaeubern: sprachSaeubern,
      // Ohne Quelle eine Handsperre wie der "Stau!"-Knopf. Mit 'tomtom' o.ae.
      // eine GEMELDETE Stoerung - nur dann rechnet die App den Vergleichsweg
      // durch den Stau mit, und nur dann gibt es gesparte Minuten zu pruefen.
      stauSetzen: function (lat, lon, minuten, quelle) {
        sperreHinzufuegen({ ort: [lat, lon], radius: 220, minuten: minuten || 10,
                            text: quelle ? 'Stau gemeldet' : 'Stau von Hand',
                            quelle: quelle || 'hand' });
        if (ziel) route();
      },
      vergleich: function () { return vergleichsweg; },
      // v63: Wahl nach gemessenem Verkehr, „Andere Route“, Ankunft
      gewaehlt: function () { return varianten[variante] || null; },
      stau: function () { return stauAufRoute(); },
      angebot: function () { return angebot; },
      stoppSetzen: function (lat, lon) { stopps.push({ ort: [lat, lon], name: 'Prüfstand' }); route(); },
      // Einen Blitzer unterschieben, ohne Overpass/atudo zu fragen. mobil=true
      // heisst "gemeldet" - dann faellt die Nahwarnung weg.
      blitzSetzen: function (lat, lon, tempo, mobil) {
        blitzer = [{ ort: [lat, lon], tempo: tempo || null, mobil: !!mobil, richtung: [] }];
        blitzerZeichnen();
      },
      zustand: function () { return { fahrmodus: fahrmodus, folgen: folgen,
        zielDa: !!ziel, kurs: kurs, tempo: Math.round(tempoKmh),
        varianten: varianten.length, limit: limitAktuell,
        angekommen: angekommen, ruhe: ruhe, wunsch: !!wunschFest, gps: gpsId !== null,
        gpsStill: letzteMeldung ? Date.now() - letzteMeldung : null,
        strassenLauf: strassenLauf ? strassenLauf.laeufe.length : 0 }; },
      profil: function () { return profilId; },
      // v61: Stau-Knopf, Zielpruefung, Nachtansicht
      anschriftLesen: anschriftLesen, punktPruefen: punktPruefen, sonnenhoehe: sonnenhoehe,
      zielOderStopp: zielOderStopp, ausweich: function () { return ausweich; }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
