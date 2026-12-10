import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { voiceParser } from "../src/app/voice-parser";
import { handleWatchCode } from "../src/app/watch";

const BASE = "https://tesla-mcp.example";
const parse = (text: string) => voiceParser.parse(text);

describe("voice parser", () => {
  it("hears the wake word KIT, however dictation spells it", () => {
    expect(voiceParser.wake("KIT, verrouille la voiture")).toBe("verrouille la voiture");
    expect(voiceParser.wake("Kitt ouvre le coffre")).toBe("ouvre le coffre");
    expect(voiceParser.wake("kit allume la clim à 21")).toBe("allume la clim à 21");
    expect(voiceParser.wake("Kid. Quelle est mon autonomie ?")).toBe("Quelle est mon autonomie ?");
    expect(voiceParser.wake("ok KIT emmène-moi à la maison")).toBe("emmène-moi à la maison");
    expect(voiceParser.wake("K.I.T. ferme les vitres")).toBe("ferme les vitres");
    expect(voiceParser.wake("KIT")).toBe("");
    expect(voiceParser.wake("Quitte verrouille la voiture")).toBe("verrouille la voiture");
    expect(voiceParser.wake("quitte, ouvre le coffre")).toBe("ouvre le coffre");
    expect(voiceParser.wake("Quite allume la clim")).toBe("allume la clim");
    expect(voiceParser.wake("quittance")).toBeNull();
  });

  it("finds the wake word inside a longer sentence", () => {
    expect(voiceParser.findWake("euh Quitte, ouvre le coffre")).toBe("ouvre le coffre");
    expect(voiceParser.findWake("alors KIT verrouille la voiture")).toBe("verrouille la voiture");
    expect(voiceParser.findWake("je quitte la maison")).toBe("la maison");
    expect(voiceParser.findWake("on achète un kitchen")).toBeNull();
    expect(voiceParser.findWake("bonjour à tous")).toBeNull();
    expect(voiceParser.wake("verrouille la voiture")).toBeNull();
    expect(voiceParser.wake("kitchen")).toBeNull();
    expect(voiceParser.wake("ouvre le coffre kit")).toBeNull();
  });

  it.each([
    ["Allume la clim à 21", "climate", { on: true, temp: 21 }],
    ["mets la clim à vingt-deux degrés", "climate", { on: true, temp: 22 }],
    ["Coupe la clim", "climate", { on: false }],
    ["Préchauffe la voiture", "climate", { on: true }],
    ["Chauffe le siège conducteur", "seat", { seat: "front_left", level: 3 }],
    ["siège passager niveau 1", "seat", { seat: "front_right", level: 1 }],
    ["éteins le siège arrière gauche", "seat", { seat: "rear_left", level: 0 }],
    ["allume le volant", "wheel", { on: true }],
    ["Dégivre le pare-brise", "defrost", { on: true }],
    ["Emmène-moi à la maison", "goHome", undefined],
    ["on rentre à la maison", "goHome", undefined],
    ["Emmène-moi au prochain rendez-vous", "goNext", undefined],
    ["Va à la gare Saint-Jean", "goTo", { place: "la gare Saint-Jean" }],
    ["emmène moi au 12 cours de l'Intendance à Bordeaux", "goTo", { place: "12 cours de l'Intendance à Bordeaux" }],
    ["Ouvre le coffre", "trunkOpen", undefined],
    ["ferme le coffre", "trunkClose", undefined],
    ["ouvre le frunk", "frunkOpen", undefined],
    ["Verrouille la voiture", "lock", undefined],
    ["déverrouille la voiture", "unlock", undefined],
    ["ouvre les vitres", "windowsVent", undefined],
    ["ferme les fenêtres", "windowsClose", undefined],
    ["ouvre la trappe", "portOpen", undefined],
    ["Lance la recharge", "charge", { on: true }],
    ["arrête la charge", "charge", { on: false }],
    ["Limite de charge à 80", "limit", { percent: 80 }],
    ["active la sentinelle", "sentry", { on: true }],
    ["désactive le mode sentinelle", "sentry", { on: false }],
    ["klaxonne", "honk", undefined],
    ["fais un appel de phares", "flash", undefined],
    ["réveille la voiture", "wake", undefined],
    ["baisse le volume", "volDown", undefined],
    ["chanson suivante", "nextTrack", undefined],
    ["mode fête", "partyOn", undefined],
    ["lance la musique dehors", "partyOn", undefined],
    ["active la boombox", "partyOn", undefined],
    ["arrête la fête", "partyOff", undefined],
    ["fin de la fête", "partyOff", undefined],
    ["mets la musique", "playPause", undefined],
  ])("understands « %s »", (text, action, args) => {
    const intent = parse(text);
    expect(intent?.action).toBe(action);
    if (args) expect(intent?.args).toEqual(args);
  });

  it.each([
    ["Quelle est mon autonomie ?", "battery"],
    ["est-ce que la voiture est verrouillée", "locked"],
    ["quelle température fait-il dans la voiture", "temperature"],
    ["où est la voiture", "position"],
    ["c'est quoi mon prochain rendez-vous", "next"],
    ["état de la voiture", "status"],
    ["résumé", "status"],
  ])("answers « %s »", (text, ask) => {
    expect(parse(text)).toEqual({ ask });
  });

  it("says when it does not understand", () => {
    expect(parse("bonjour")).toBeNull();
    expect(parse("")).toBeNull();
  });

  it("is served to the page as a self-contained script", async () => {
    const script = await (await SELF.fetch(`${BASE}/app/voice.js`)).text();
    expect(script).toContain("const __name = (target) => target;");
    expect(script).toContain("window.VoiceParser = (function makeVoiceParser()");
    expect(script).not.toMatch(/\bfetch\(|XMLHttpRequest|import\(/);
  });
});

describe("Apple Watch", () => {
  beforeEach(async () => {
    await env.OAUTH_KV.delete("watch:token-hash");
    await env.OAUTH_KV.delete("widget:token-hash");
  });

  const code = (body: unknown) =>
    handleWatchCode(new Request(`${BASE}/app/watch`, { method: "POST", body: JSON.stringify(body) }), env);
  const voix = (token: string | null, body: string) =>
    SELF.fetch(`${BASE}/voix`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": `198.51.100.${Math.floor(Math.random() * 200)}`,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body,
    });

  it("creates a code shown once, checks it, and revokes it", async () => {
    expect(await (await code({})).json()).toEqual({ exists: false });
    const created = (await (await code({ action: "create" })).json()) as { exists: boolean; token: string };
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await (await code({})).json()).toEqual({ exists: true });
    expect((await env.OAUTH_KV.get("watch:token-hash")) ?? "").not.toContain(created.token);

    expect((await voix(null, JSON.stringify({ texte: "klaxonne" }))).status).toBe(401);
    expect((await voix("x".repeat(43), JSON.stringify({ texte: "klaxonne" }))).status).toBe(401);
    const unknown = await voix(created.token, JSON.stringify({ texte: "bonjour" }));
    expect(unknown.status).toBe(200);
    expect(unknown.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await unknown.text()).toBe("Je n'ai pas compris « bonjour ».");
    expect(await (await voix(created.token, JSON.stringify({ texte: "  " }))).text()).toBe("Je n'ai rien entendu.");
    // Siri may pass the wake word along: it is dropped before parsing.
    expect(await (await voix(created.token, JSON.stringify({ texte: "KIT, bonjour" }))).text()).toBe(
      "Je n'ai pas compris « bonjour ».",
    );
    expect(await (await voix(created.token, JSON.stringify({ texte: "KIT" }))).text()).toBe("Je n'ai rien entendu.");

    const inAddress = await SELF.fetch(`${BASE}/voix?cle=${created.token}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "CF-Connecting-IP": "198.51.100.250" },
      body: "bonjour",
    });
    expect(inAddress.status).toBe(200);
    expect(await inAddress.text()).toBe("Je n'ai pas compris « bonjour ».");
    const wrongInAddress = await SELF.fetch(`${BASE}/voix?cle=${"y".repeat(43)}`, {
      method: "POST",
      headers: { "CF-Connecting-IP": "198.51.100.251" },
      body: "klaxonne",
    });
    expect(wrongInAddress.status).toBe(401);
    // The Scriptable widget: the same code, the car's state as JSON.
    const widget = (token: string) =>
      SELF.fetch(`${BASE}/widget`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.252" },
      });
    expect((await widget("z".repeat(43))).status).toBe(401);
    // The widget's own code: made apart, kept as a hash, and refused by /voix.
    const made = (await (await code({ action: "widget" })).json()) as { exists: boolean; widgetToken: string };
    expect(made.exists).toBe(true);
    expect(made.widgetToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await env.OAUTH_KV.get("widget:token-hash")) ?? "").not.toContain(made.widgetToken);
    expect((await voix(made.widgetToken, JSON.stringify({ texte: "bonjour" }))).status).toBe(401);
    // The widget's car pictures: none yet, then the one asked for.
    const picture = (token: string, state: string) =>
      SELF.fetch(`${BASE}/widget?image=${state}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.252" },
      });
    expect((await picture(made.widgetToken, "charge")).status).toBe(404);
    await env.OAUTH_KV.put("app:widget-charge", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]));
    const charged = await picture(made.widgetToken, "charge");
    expect(charged.status).toBe(200);
    expect(charged.headers.get("Content-Type")).toBe("image/png");
    expect((await picture(made.widgetToken, "autre")).status).toBe(404);
    expect((await picture("z".repeat(43), "charge")).status).toBe(401);
    await env.OAUTH_KV.delete("app:widget-charge");
    expect(await (await code({ action: "revoke" })).json()).toEqual({ exists: false });
    expect((await widget(created.token)).status).toBe(401);
    expect((await voix(created.token, JSON.stringify({ texte: "klaxonne" }))).status).toBe(401);
  });

  it("refuses unknown actions and bad JSON", async () => {
    expect((await code({ action: "steal" })).status).toBe(400);
    const bad = await handleWatchCode(new Request(`${BASE}/app/watch`, { method: "POST", body: "nope" }), env);
    expect(bad.status).toBe(400);
  });

  it("keeps /app/watch behind the session", async () => {
    const response = await SELF.fetch(`${BASE}/app/watch`, { method: "POST", body: "{}" });
    expect([401, 403]).toContain(response.status);
  });
});
