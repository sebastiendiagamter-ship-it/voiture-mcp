// Voice commands: turns a French sentence ("allume la clim à 21",
// "emmène-moi à la maison", "quelle est mon autonomie ?") into an intent.
// Pure and local: no network, no model. The same code runs in two places:
// the /app page gets it as /app/voice.js (VOICE_SCRIPT, the factory's own
// source text), and /voix, the Apple Watch shortcut's endpoint, imports it.
// Keep everything inside makeVoiceParser: its source is sent to the browser
// as is, so it must not use anything from outside its own body.

export type VoiceIntent = {
  action?: string;
  args?: Record<string, unknown>;
  label?: string;
  risky?: boolean;
  ask?: string;
};

export function makeVoiceParser() {
  const SEATS = [
    { key: "rear_left", words: /arriere gauche/ },
    { key: "rear_right", words: /arriere droit/ },
    { key: "rear_center", words: /arriere (du )?milieu|arriere central|milieu/ },
    { key: "front_right", words: /passager/ },
    { key: "front_left", words: /conducteur|chauffeur|mon siege|siege avant gauche/ },
  ];
  const NUMBERS = {
    deux: 2,
    trois: 3,
    quatre: 4,
    cinq: 5,
    seize: 16,
    "dix sept": 17,
    "dix huit": 18,
    "dix neuf": 19,
    vingt: 20,
    "vingt et un": 21,
    "vingt deux": 22,
    "vingt trois": 23,
    "vingt quatre": 24,
    "vingt cinq": 25,
    "vingt six": 26,
    "vingt sept": 27,
    "vingt huit": 28,
    cinquante: 50,
    soixante: 60,
    "soixante dix": 70,
    "quatre vingt": 80,
    "quatre vingts": 80,
    "quatre vingt dix": 90,
    cent: 100,
  };

  /** Lower case, no accents, no punctuation but the decimal comma, single spaces. */
  function normalize(text: unknown): string {
    let n = String(text || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[’'`-]/g, " ")
      .replace(/(\d),(\d)/g, "$1.$2")
      .replace(/[^a-z0-9.%°? ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    // Spelled-out numbers, longest first, so "vingt deux" wins over "vingt".
    for (const word of Object.keys(NUMBERS).sort((a, b) => b.length - a.length)) {
      n = n.replace(new RegExp(`\\b${word}\\b`, "g"), String(NUMBERS[word as keyof typeof NUMBERS]));
    }
    return n;
  }

  const firstNumber = (n: string): number | null => {
    const m = /(\d+(?:\.\d+)?)/.exec(n);
    return m ? Number(m[1]) : null;
  };
  const has = (n: string, re: RegExp): boolean => re.test(n);
  const OFF = /\b(eteins|eteindre|eteint|coupe|couper|arrete|arreter|stop|desactive|desactiver|enleve)\b/;
  const ON =
    /\b(allume|allumer|lance|lancer|demarre|demarrer|active|activer|mets|mettre|met|chauffe|chauffer|branche)\b/;
  const CLOSE = /\b(ferme|fermer|monte|monter|remonte|remonter)\b/;
  const QUESTION =
    /\?|^(est ce que|est ce qu|quel|quelle|quels|quelles|combien|ou est|ou se trouve|c est quoi)\b|\best elle\b|\bsuis je\b/;

  /** The destination after "emmène-moi à …", in the words the user said. */
  function destination(raw: unknown): string {
    const m =
      /\b(?:emm[eè]ne[- ]moi|conduis[- ]moi|guide[- ]moi|va|aller|allons|navigue|navigation|itin[ée]raire|gps|direction|route)\s+(?:(?:jusqu['’ ]\s*[aà]|vers|pour|aux|au|chez|sur|[aà])\s+)?(.+)$/i.exec(
        String(raw || "").trim(),
      );
    if (!m) return "";
    return (m[1] ?? "").replace(/[.?!]+$/, "").trim();
  }

  /**
   * The intent of a sentence:
   *   { action, args?, label, risky? }   a command, run as soon as it is heard
   *                                      (risky marks what opens or unlocks)
   *   { ask }                            a question about the car
   *   null                               not understood
   */
  function parse(raw: unknown): VoiceIntent | null {
    const n = normalize(raw);
    if (!n) return null;

    // Questions first: "est-ce que la voiture est verrouillée ?" is not an order.
    if (has(n, QUESTION) || /^(batterie|autonomie)$/.test(n) || /^(etat|resume|statut)\b/.test(n)) {
      if (has(n, /verrouill|ferme a cle|fermee/)) return { ask: "locked" };
      if (has(n, /temperature|fait il|chaud|froid/)) return { ask: "temperature" };
      if (has(n, /ou est|ou se trouve|position|garee/)) return { ask: "position" };
      if (has(n, /rendez vous|rdv|agenda/)) return { ask: "next" };
      if (has(n, /sentinelle/)) return { ask: "sentry" };
      if (has(n, /charge|batterie|autonomie|km|kilometre|pourcentage|%/)) return { ask: "battery" };
      return { ask: "status" };
    }

    // Navigation.
    if (
      has(n, /\b(maison|chez moi|domicile)\b/) &&
      has(n, /\b(emmene|ramene|rentre|rentrer|retour|va|aller|gps|navigation|itineraire|direction|conduis|guide)\b/)
    ) {
      return { action: "goHome", label: "Itinéraire vers la maison" };
    }
    if (
      has(n, /prochain (rendez vous|rdv)/) &&
      has(n, /\b(emmene|va|aller|gps|navigation|itineraire|direction|conduis|guide|envoie)\b/)
    ) {
      return { action: "goNext", label: "Itinéraire vers le prochain rendez-vous" };
    }
    if (has(n, /\b(emmene moi|conduis moi|guide moi|navigue|itineraire|direction)\b|^(va|aller|gps)\b/)) {
      const place = destination(raw);
      if (place) return { action: "goTo", args: { place }, label: `Itinéraire vers ${place}` };
    }

    // Climate.
    if (has(n, /degivr/)) {
      return has(n, OFF)
        ? { action: "defrost", args: { on: false }, label: "Arrêter le dégivrage" }
        : { action: "defrost", args: { on: true }, label: "Dégivrage maximal" };
    }
    if (has(n, /\bvolant\b/)) {
      return has(n, OFF)
        ? { action: "wheel", args: { on: false }, label: "Éteindre le volant chauffant" }
        : { action: "wheel", args: { on: true }, label: "Allumer le volant chauffant" };
    }
    if (has(n, /\bsiege|sieges\b/)) {
      const seat = SEATS.find((s) => s.words.test(n))?.key ?? "front_left";
      let level = 3;
      if (has(n, OFF) || has(n, /\bniveau 0\b/)) level = 0;
      else if (has(n, /\b(faible|doucement|un peu|niveau 1|au 1|a 1)\b/)) level = 1;
      else if (has(n, /\b(moyen|niveau 2|au 2|a 2)\b/)) level = 2;
      const names: Record<string, string> = {
        front_left: "conducteur",
        front_right: "passager",
        rear_left: "arrière gauche",
        rear_center: "arrière milieu",
        rear_right: "arrière droit",
      };
      return {
        action: "seat",
        args: { seat, level },
        label: level ? `Siège ${names[seat]} chauffant, niveau ${level}` : `Éteindre le siège ${names[seat]}`,
      };
    }
    if (has(n, /\b(clim|climatisation|chauffage|temperature|degres|°)\b|prechauff|rechauffe|chauffe la voiture/)) {
      if (has(n, OFF)) return { action: "climate", args: { on: false }, label: "Couper la climatisation" };
      const t = firstNumber(n);
      if (t !== null && t >= 15 && t <= 28) {
        return {
          action: "climate",
          args: { on: true, temp: t },
          label: `Climatisation à ${String(t).replace(".", ",")} °C`,
        };
      }
      return { action: "climate", args: { on: true }, label: "Allumer la climatisation" };
    }

    // Openings (the risky ones need a confirming tap).
    if (has(n, /\bfrunk\b|coffre avant/)) {
      return { action: "frunkOpen", label: "Ouvrir le coffre avant", risky: true };
    }
    if (has(n, /\bcoffre\b/)) {
      return has(n, CLOSE)
        ? { action: "trunkClose", label: "Fermer le coffre" }
        : { action: "trunkOpen", label: "Ouvrir le coffre", risky: true };
    }
    if (has(n, /\b(vitre|vitres|fenetre|fenetres)\b/)) {
      return has(n, CLOSE)
        ? { action: "windowsClose", label: "Fermer les vitres" }
        : { action: "windowsVent", label: "Entrouvrir les vitres", risky: true };
    }
    if (has(n, /\btrappe\b|prise de charge|port de charge/)) {
      return has(n, CLOSE)
        ? { action: "portClose", label: "Fermer la trappe de recharge" }
        : { action: "portOpen", label: "Ouvrir la trappe de recharge", risky: true };
    }
    if (has(n, /deverrouill|\bouvre (la voiture|les portes|la porte|la tesla)\b/)) {
      return { action: "unlock", label: "Déverrouiller la voiture", risky: true };
    }
    if (has(n, /verrouill|\bferme (la voiture|les portes|la porte|la tesla|a cle)\b/)) {
      return { action: "lock", label: "Verrouiller la voiture" };
    }
    if (has(n, /sentinelle/)) {
      return has(n, OFF)
        ? { action: "sentry", args: { on: false }, label: "Désactiver le mode Sentinelle", risky: true }
        : { action: "sentry", args: { on: true }, label: "Activer le mode Sentinelle" };
    }

    // Charging.
    if (has(n, /\blimite\b/)) {
      const p = firstNumber(n);
      if (p !== null && p >= 50 && p <= 100)
        return { action: "limit", args: { percent: Math.round(p) }, label: `Limite de charge à ${Math.round(p)} %` };
    }
    if (has(n, /\b(charge|recharge|charger|recharger)\b/)) {
      if (has(n, OFF)) return { action: "charge", args: { on: false }, label: "Arrêter la recharge" };
      if (has(n, ON) || has(n, /\b(commence|recharge la|charge la)\b/))
        return { action: "charge", args: { on: true }, label: "Lancer la recharge" };
    }

    // Signals.
    if (has(n, /klaxon/)) return { action: "honk", label: "Klaxonner" };
    if (has(n, /\bphares?\b|appel de phare|clignote|flash/)) return { action: "flash", label: "Appel de phares" };
    if (has(n, /\b(trouve|retrouve|localise)\b.*\b(voiture|tesla)\b/))
      return { action: "flash", label: "Appel de phares" };
    if (has(n, /reveill/)) return { action: "wake", label: "Réveiller la voiture" };

    // Party mode: the music through the external speaker (Boombox), with
    // Camp Mode keeping the car on.
    if (has(n, /\b(fete|boombox)\b|musique (dehors|exterieur|a l exterieur)/)) {
      return has(n, OFF) || has(n, /\b(fin|finie|termine|terminer)\b/)
        ? { action: "partyOff", label: "Terminer le mode fête" }
        : { action: "partyOn", label: "Lancer le mode fête" };
    }

    // Media.
    if (has(n, /\bvolume\b|\bson\b|plus fort|moins fort/)) {
      if (has(n, /\b(baisse|baisser|moins fort|diminue)\b/)) return { action: "volDown", label: "Baisser le volume" };
      return { action: "volUp", label: "Monter le volume" };
    }
    if (has(n, /\b(suivant|suivante|prochaine chanson|prochain morceau)\b/))
      return { action: "nextTrack", label: "Morceau suivant" };
    if (has(n, /\b(precedent|precedente)\b/)) return { action: "prevTrack", label: "Morceau précédent" };
    if (has(n, /\b(pause|lecture|play|reprends|musique)\b/)) return { action: "playPause", label: "Lecture / pause" };

    return null;
  }

  const EXAMPLES = [
    "Allume la clim à 21",
    "Chauffe le siège conducteur",
    "Emmène-moi à la maison",
    "Emmène-moi au prochain rendez-vous",
    "Va à la gare Saint-Jean",
    "Ouvre le coffre",
    "Verrouille la voiture",
    "Lance la recharge",
    "Limite de charge à 80",
    "Quelle est mon autonomie ?",
    "Mode fête",
  ];

  // The wake word: on the phone, a spoken command only counts when it starts
  // with "KIT", however dictation spells it (Kit, Kitt, KITT, Kid, K.I.T…).
  const WAKE =
    /^\s*(?:(?:ok|hey|eh|he|allo)\s+)?(?:kitt?e?s?|quitt?e?s?|kid|k\.?\s?i\.?\s?t\.?)(?=[\s,.!?:;]|$)[\s,.!?:;]*/i;
  /** The sentence after the wake word, or null when it does not start with it. */
  function wake(text: string): string | null {
    const found = WAKE.exec(text || "");
    return found ? text.slice(found[0].length).trim() : null;
  }

  // The same word heard inside a longer sentence (« euh… KIT, ouvre le coffre »),
  // for the always-on listening, which only acts when the rest is a command.
  const WAKE_INSIDE =
    /(?:^|[\s,.!?:;'’])(?:(?:ok|hey|eh|he|allo)\s+)?(?:kitt?e?s?|quitt?e?s?|kid|k\.?\s?i\.?\s?t\.?)(?=[\s,.!?:;]|$)[\s,.!?:;]*/i;
  /** The words after the first wake word anywhere in the sentence, or null. */
  function findWake(text: string): string | null {
    const found = WAKE_INSIDE.exec(text || "");
    return found ? text.slice(found.index + found[0].length).trim() : null;
  }

  return { parse, normalize, wake, findWake, EXAMPLES };
}

export const voiceParser = makeVoiceParser();

/** The browser copy, for /app/voice.js. */
// The bundler may wrap functions in __name(fn, "name") to keep their names;
// the browser copy gets a no-op __name so the factory's source runs as is.
export const VOICE_SCRIPT = `// Commandes vocales de l'appli « Ma voiture » (source : src/app/voice-parser.ts).
"use strict";
(() => {
  const __name = (target) => target;
  window.VoiceParser = (${makeVoiceParser.toString()})();
})();
`;
