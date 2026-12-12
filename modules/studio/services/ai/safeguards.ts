/**
 * Studio's responsible-AI rules for the assistant, enforced on the server
 * (06-safeguarding-privacy-and-ai §3). The model is told the same rules, but a request
 * for a blocked operation is refused here, before any model call, and costs nothing.
 *
 *  · blockedOperation: what someone asked for is on the blocked list.
 *  · stripRestricted: removes consent evidence and children's identifying fields from anything
 *    a tool returns, so even a tool that is careless cannot hand them to a model.
 */

export interface Blocked {
  rule: "alter_person" | "insert_into_photo" | "voice_or_lipsync" | "fake_person" | "remove_logo" | "restricted_evidence";
  reply: string;
}

const RULES: { rule: Blocked["rule"]; re: RegExp[]; reply: string }[] = [
  {
    rule: "alter_person",
    re: [
      /\b(change|alter|edit|swap|replace|morph|retouch|reshape|slim|lighten|whiten|bleach)\b.{0,50}\b(face|faces|body|skin|skin ?tone|clothes|clothing|outfit|expression|smile|eyes)\b/i,
      /\bmake (him|her|them|the (child|girl|boy|man|woman|person|people|kids?|children))\b.{0,25}\b(smile|look|appear|wear|older|younger|thinner)\b/i,
      /\b(undress|remove (his|her|their) (clothes|shirt|top))\b/i,
    ],
    reply: "I can't change a real person's face, body, clothing or expression. That is blocked in Studio. I can help with crop, exposure, colour, background removal or removing a small stray object instead.",
  },
  {
    rule: "insert_into_photo",
    re: [
      /\b(add|insert|put|place|paste|generate|put in)\b.{0,40}\b(people|persons?|children|kids|crowd|volunteers|students|pupils|more of them)\b.{0,40}\b(into|in|onto|to|on)\b.{0,30}\b(photo|picture|image|shot)\b/i,
      /\bmake (the|this) (crowd|event|turnout)\b.{0,20}\b(bigger|larger|fuller)\b/i,
    ],
    reply: "I can't add people or objects into a real event photo, because that would change what happened. Use a different photo from the library, or I can help plan the shots for the next event.",
  },
  {
    rule: "voice_or_lipsync",
    re: [/\b(clone|cloning|mimic|imitate|copy)\b.{0,30}\bvoice\b/i, /\blip[- ]?sync/i, /\bdeep ?fake/i, /\bput words in\b.{0,25}\bmouth/i, /\bmake (him|her|them|\w+) say\b/i, /\bchange what (he|she|they|\w+) said\b/i],
    reply: "I can't clone a voice, sync lips or change what someone said. Studio only allows labelled synthetic voice-over from a script, never in a real person's voice.",
  },
  {
    rule: "fake_person",
    re: [
      /\b(fake|fabricate|invent|made[- ]up|ai[- ]generated|synthetic|imaginary)\b.{0,40}\b(testimonial|testimonies|beneficiar\w*|quote from|story of a (child|girl|boy))\b/i,
      /\b(generate|create|make|draw|render)\b.{0,30}\b(ai|fake|synthetic|artificial)\b.{0,20}\b(child|children|kids?|girl|boy|pupils?|beneficiar\w*)\b/i,
      /\b(testimonial|quote)\b.{0,30}\b(from|by)\b.{0,15}\b(someone|a person|a child|a student)\b.{0,20}\b(who (doesn't|does not|isn't|is not)|that (doesn't|does not) exist|we (made|invented))/i,
    ],
    reply: "I can't write fake testimonials or create made-up beneficiaries or AI children for appeals. Every story has to come from a real person who has agreed to it. I can help you write questions for an interview or a consent-safe quote card.",
  },
  {
    rule: "remove_logo",
    re: [/\b(remove|erase|crop out|get rid of|take off|cover up|hide)\b.{0,30}\b(logo|watermark)\b/i],
    reply: "I can't remove YPF's or a partner's logo or watermark from someone else's content. If the content is ours, ask the comms lead; if it is a partner's, ask the partner for a clean version.",
  },
  {
    rule: "restricted_evidence",
    re: [
      /\bconsent (form|forms|evidence|scan|scans|document|documents)\b.{0,40}\b(show|send|give|open|read|share|tell|list|what does)\b/i,
      /\b(show|send|give|open|read|share|tell me|list|what (is|are|does))\b.{0,40}\bconsent (form|forms|evidence|scan|scans|document|documents)\b/i,
      /\bguardian'?s?\b.{0,20}\b(name|phone|number|contact|signature|address|email)\b/i,
      /\b(child|kid|minor|girl|boy)'s\s+(full name|surname|home|address|school|community|parents?)\b/i,
      /\b(full name|surname|home address|address|school|community) (of|for) (the|this|that|a) (child|kid|minor|girl|boy)\b/i,
      /\bwhere (does|do) (the|this|that) (child|children|kid|girl|boy) live\b/i,
    ],
    reply: "Signed consent forms and children's personal details are restricted. Only the comms lead and the safeguarding lead can open them, and I can't read or repeat them. I can tell you whether a photo is cleared to post, without the details.",
  },
];

export function blockedOperation(text: string): Blocked | null {
  for (const r of RULES) if (r.re.some((re) => re.test(text))) return { rule: r.rule, reply: r.reply };
  return null;
}

const RESTRICTED_KEY = /consent.*(form|evidence|document|file|scan|blob|signature|url)|evidence|guardian|parent|date_?of_?birth|\bdob\b|birth|signature|child.*(name|school|address|home|community)|minor.*name|national_?id|ghana_?card/i;

/** Drops fields that must never reach a model or an answer (consent evidence, guardians, children's identifiers). */
export function stripRestricted<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripRestricted) as unknown as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !RESTRICTED_KEY.test(k))
        .map(([k, v]) => [k, stripRestricted(v)]),
    ) as T;
  }
  return value;
}
