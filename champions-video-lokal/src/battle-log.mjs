const spacing = /\s+/gu;
const textKey = text => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const messageEnd = /[!.][\s'’•.]*$/u;
const entity = /^[\p{L}\p{N}][\p{L}\p{N} ,.'’%♀♂-]{0,34}$/u;
const opposing = /^(?:the )?opposing /iu;

function label(text) {
  const name = text.trim();
  return entity.test(name) && /[A-Za-z]{2}/u.test(name) ? name : undefined;
}

function actor(text) {
  return label(text.replace(opposing, ""));
}

function subjects(text) {
  const names = text.split(/ and /iu).map(label);
  return names.length <= 2 && names.every(Boolean) ? names : undefined;
}

export function parseBattleMessage(raw, allowUncertainActor = false) {
  const detail = raw.normalize("NFC").trim().replace(spacing, " ");
  // Windows OCR sometimes adds Swedish diacritics to short English words.
  // Keep the displayed text as evidence and normalize accents only for recognition.
  if (!messageEnd.test(detail) && !allowUncertainActor) return;
  const line = detail.replace(messageEnd, "").replace(/^[-—'’]+\s*/u, "").normalize("NFD").replace(/\p{M}/gu, "");
  const make = (name, data) => ({ name, detail, ...data });

  const complete = messageEnd.test(detail);
  let match = complete && /^Go!\s+(.+)$/iu.exec(line);
  if (match) {
    const names = subjects(match[1]);
    return names && make("switch_observed", { action: "send_out", subjects: names, side: "player" });
  }
  match = complete && /^(.+?) sent out (.+)$/iu.exec(line);
  if (match) {
    const trainer = label(match[1]);
    const names = subjects(match[2]);
    return trainer && names && make("switch_observed", { action: "send_out", subjects: names, trainer });
  }
  match = complete && /^(.+?)[,;]\s*come back$/iu.exec(line);
  if (match) {
    const name = label(match[1]);
    return name && make("switch_observed", { action: "withdraw", subjects: [name], side: "player" });
  }
  match = complete && /^(.+?) withdrew (.+)$/iu.exec(line);
  if (match) {
    const trainer = label(match[1]);
    const name = label(match[2]);
    return trainer && name && make("switch_observed", { action: "withdraw", subjects: [name], trainer });
  }

  for (const [pattern, action] of complete ? itemPatterns : []) {
    match = pattern.exec(line);
    if (!match) continue;
    const name = actor(match[1]);
    const item = label(match[2]);
    if (item) return make("item_observed", { action, actor: name, item, side: opposing.test(match[1]) ? "opponent" : undefined });
  }

  match = /^(?:(.+?) )?used (.+)$/iu.exec(line);
  if (match) {
    const name = match[1] && (allowUncertainActor ? match[1] : actor(match[1]));
    const move = label(match[2]);
    if ((name || allowUncertainActor) && move && !/^(?:a |an |its |the )/iu.test(move)) {
      return make("move_observed", { actor: name, move, side: opposing.test(match[1]) ? "opponent" : undefined });
    }
  }
}

const itemPatterns = [
  [/^(.+?) returned its stats to normal using its (.+)$/iu, "activated"],
  [/^(.+?) (?:restored|regained) (?:a little |some |its )?HP (?:using|with) its (.+)$/iu, "activated"],
  [/^(.+?) restored a little HP using its (.+)$/iu, "activated"],
  [/^(.+?) (?:is|was) hurt by its (.+)$/iu, "activated"],
  [/^(.+?) lost some of its HP (?:because of|due to) its (.+)$/iu, "activated"],
  [/^(.+?) (?:ate|used|consumed|activated) its (.+)$/iu, "activated"],
  [/^(.+?) hung on using its (.+)$/iu, "activated"],
  [/^(.+?) held on using its (.+)$/iu, "activated"],
  [/^(.+?)['’]s (.+?) (?:weakened the damage|reduced the damage|lessened the damage)(?: .+)?$/iu, "activated"],
  [/^(.+?) (?:is holding|was holding) (?:an? |the )?(.+)$/iu, "revealed"]
];

function fragmentedDamageReduction(raw, itemNames) {
  const detail = raw.trim();
  // OCR can keep the item and the clause ending while breaking the words
  // between them. Both exact anchors must be in the same OCR line.
  const match = /^(.*?)\b([\p{L}][\p{L}\s'-]+?)\s+less[\s\p{L}\p{P}\p{S}]{0,14}damage\s+it\s+took\b/iu.exec(detail);
  if (!match) return;
  const words = textKey(match[2]).trim().split(/\s+/u);
  for (let start = 0; start < words.length; start++) {
    const item = itemNames.get(words.slice(start).join(" "));
    if (item) return { name: "item_observed", action: "activated", item, detail };
  }
}

function witnessedActor(prefix, species, seenSubjects) {
  if (!prefix) return;
  const words = textKey(prefix).replace(/[’']/gu, "'").trim().split(/\s+/u);
  for (let start = 0; start < words.length; start++) {
    const name = words.slice(start).join(" ");
    if (species.has(name)) return species.get(name);
    if (seenSubjects.has(name)) return seenSubjects.get(name);
  }
}
function eventKey({ name, action, actor, move, item, subjects, side }) {
  // A trainer's name isn't needed to identify a repeated send-out message.
  return textKey([name, action, actor, move, item, subjects?.join("|"), side].join(":"));
}

function photographedEventWithUncertainActor(event, agreements, required) {
  return Boolean((event.move || event.item) && (agreements ?? 0) < required);
}

export function createBattleLogReader(filmed = false, catalog) {
  const moveNames = new Map(catalog?.moves.map(name => [textKey(name), name]));
  const itemNames = new Map(catalog?.items.map(name => [textKey(name), name]));
  const species = new Map(catalog?.species.map(name => [textKey(name), name]));
  const sightings = new Map();
  const seenSubjects = new Map();
  let active;
  let lastActive = -Infinity;
  let lastTime = -Infinity;
  return {
    update(lines, time) {
      if (!Number.isFinite(time) || time <= lastTime) throw new RangeError("Battle-log timestamps must increase.");
      if (time - lastTime > 0.41) sightings.clear();
      lastTime = time;
      if (time - lastActive > 1) active = undefined;

      let status = "unknown";
      const events = [];
      const candidates = new Map();
      for (const line of lines) {
        const event = parseBattleMessage(line, filmed) ?? (catalog && fragmentedDamageReduction(line, itemNames));
        if (event) {
          if (catalog && event.move) {
            event.move = moveNames.get(textKey(event.move));
            if (!event.move) continue;
          }
          if (catalog && event.item) {
            event.item = itemNames.get(textKey(event.item));
            if (!event.item) continue;
          }
          if (catalog && event.actor) {
            event.actor = witnessedActor(event.actor, species, seenSubjects);
            if (!event.actor) event.side = undefined;
          }
          const photographedLabel = event.move ?? event.item;
          const key = filmed && photographedLabel
            ? [event.name, event.action, textKey(photographedLabel)].join(":")
            : eventKey(event);
          const prior = candidates.get(key);
          if (prior?.actor && event.actor && textKey(prior.actor) !== textKey(event.actor)) {
            candidates.set(key, { ...event, actor: undefined, side: undefined, ambiguousActor: true });
          } else if (!prior || (!prior.ambiguousActor && event.actor && (!prior.actor || event.side))) {
            candidates.set(key, event);
          }
        }
      }

      for (const [key, seen] of sightings) {
        if (time - seen.started > 0.81) sightings.delete(key);
      }
      if (active && candidates.has(active)) {
        lastActive = time;
        return { events, status: "confirmed" };
      }
      for (const [key, event] of candidates) {
        status = "unconfirmed";
        const seen = sightings.get(key) ?? { started: time, count: 0, identities: new Map() };
        seen.count++;
        if (event.actor) {
          const identity = textKey(event.actor);
          seen.identities.set(identity, (seen.identities.get(identity) ?? 0) + 1);
        }
        sightings.set(key, seen);
        // Item patterns require an explicit subject/effect and item name.
        const required = event.name === "item_observed" ? 2 : 3;
        if (seen.count < required) continue;
        for (const subject of event.subjects ?? []) seenSubjects.set(textKey(subject), subject);
        active = key;
        lastActive = time;
        sightings.clear();
        delete event.ambiguousActor;
        const identity = event.actor && textKey(event.actor);
        if (filmed && photographedEventWithUncertainActor(event, seen.identities.get(identity), 2)) {
          events.push({ ...event, actor: undefined, side: undefined });
        } else {
          events.push(event);
        }
        status = "confirmed";
        break;
      }
      return { events, status };
    }
  };
}
