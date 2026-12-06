const spacing = /\s+/gu;
import { createNameMatcher, textKey } from "./ocr-name-match.mjs";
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

  match = /^(?:(.+?)['’]s\s+)?Ability\s*[:–-]\s*(.+)$/iu.exec(line);
  if (match) {
    const ability = label(match[2]);
    if (ability) return make("ability_observed", { action: "revealed", ability, actor: match[1] && actor(match[1]) });
  }
  match = /^(?:(.+?)['’]s\s+)?Held Item\s*[:–-]\s*(.+)$/iu.exec(line);
  if (match) {
    const item = label(match[2]);
    if (item) return make("item_observed", { action: "revealed", item, actor: match[1] && actor(match[1]) });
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
  const words = match[2].trim().split(/\s+/u);
  const matches = [];
  for (let start = 0; start < words.length; start++) {
    const item = itemNames(words.slice(start).join(" "));
    if (item) matches.push(item);
  }
  const exact = matches.filter(item => !item.correction);
  const candidates = exact.length ? exact.slice(0, 1) : matches;
  if (candidates.length === 1) {
    const [item] = candidates;
    return { name: "item_observed", action: "activated", item: item.name, detail, ocrCorrection: item.correction };
  }
}

function fragmentedBattleAction(raw, matchers, species, seenSubjects) {
  const detail = raw.trim();
  const line = textKey(detail)
    .replace(/[!.][\s'’_–—-]*$/u, "")
    .replace(/[^\p{L}\p{N}\s'’]/gu, "");
  const movePattern = /^(?:(.*?)\s+)?(used|tsed|jsed|csed|osed|lsed|sed|ued|use|wed|esed|ed|d|us)\s+(\p{L}.*)$/u;
  const move = movePattern.exec(line);
  if (move) {
    const name = witnessedActor(move[1], species, seenSubjects);
    if (!name && /^(?:ed|d|us)$/u.test(move[2])) return;
    const match = matchers.move(move[3]);
    if (match) return {
      name: "move_observed", detail, move: match.name, actor: name,
      side: name && opposing.test(move[1]) ? "opponent" : undefined,
      ocrCorrection: match.correction, approximateContext: true
    };
  }
  const compact = /^(.+?)\s+(?:used|use)\s?['’]?(\p{L}.*)$/u.exec(line);
  if (compact) {
    const match = matchers.move(compact[2]);
    if (match) return {
      name: "move_observed", detail, move: match.name,
      actor: witnessedActor(compact[1], species, seenSubjects),
      ocrCorrection: match.correction, approximateContext: true
    };
  }
  const withdraw = /^(\p{L}[\p{L}\s-]+?)\s+come\s+(?:back|backl)$/u.exec(line);
  if (withdraw) {
    const known = witnessedActor(withdraw[1], species, seenSubjects);
    const match = known ? { name: known } : matchers.switchSpecies(withdraw[1]);
    if (match) return {
      name: "switch_observed", detail, action: "withdraw", subjects: [match.name], side: "player",
      ocrCorrection: match.correction, approximateContext: true
    };
  }  const send = /^(?:.+?\s+)?(?:sent|sed|seet|seqt|seft|segt)\s+(?:out|oat)\s+(\p{L}[\p{L}\s-]+)$/u.exec(line);
  if (send) {
    const [read] = send[1].trim().split(/\s+and\s+/u);
    if (read !== send[1].trim()) return;
    const match = matchers.switchSpecies(read);
    if (match) return {
      name: "switch_observed", detail, action: "send_out", subjects: [match.name],
      ocrCorrection: match.correction, approximateContext: true
    };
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
function eventKey({ name, action, actor, move, item, ability, subjects, side }) {
  // A trainer's name isn't needed to identify a repeated send-out message.
  return textKey([name, action, actor, move, item, ability, subjects?.join("|"), side].join(":"));
}

function photographedEventWithUncertainActor(event, agreements, required) {
  return Boolean((event.move || event.item || event.ability) && (agreements ?? 0) < required);
}

export function createBattleLogReader(filmed = false, catalog, { approximate = false, minEvidenceSpacing = 0, eventKinds } = {}) {
  const matchers = {
    move: createNameMatcher(catalog?.moves, approximate),
    item: createNameMatcher(catalog?.items, approximate),
    ability: createNameMatcher(catalog?.abilities, approximate),
    switchSpecies: createNameMatcher(catalog?.species, approximate)
  };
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
      for (const [index, line] of lines.entries()) {
        // Windows OCR line order can put an ability directly after the Held Item label.
        const adjacentLabel = /^(ability|held item)\s*:?$/iu.exec(line.trim())?.[1];
        const adjacentValue = adjacentLabel && (catalog || /^ability$/iu.test(adjacentLabel)) && lines[index + 1];
        const parsed = adjacentValue
          ? parseBattleMessage(adjacentLabel + ": " + adjacentValue, true)
          : parseBattleMessage(line, filmed);
        if (adjacentValue && parsed) parsed.detail = line + "\n" + adjacentValue;
        let event = parsed ?? (catalog && fragmentedDamageReduction(line, matchers.item));
        if (approximate && (!event || (event.move && !matchers.move(event.move)) ||
          (event.action === "withdraw" && !event.subjects.some(name => witnessedActor(name, species, seenSubjects))))) {
          event = fragmentedBattleAction(line, matchers, species, seenSubjects) ?? event;
        }
        if (event && (!eventKinds || eventKinds.includes(event.name))) {
          const field = event.move ? "move" : event.item ? "item" : event.ability ? "ability" : undefined;
          if (field && (catalog || field === "ability") && parsed && !event.approximateContext) {
            const match = matchers[field](event[field]);
            if (!match) continue;
            event[field] = match.name;
            if (match.correction) event.ocrCorrection = match.correction;
          }
          if (catalog && event.actor) {
            event.actor = witnessedActor(event.actor, species, seenSubjects);
            if (!event.actor) event.side = undefined;
          }
          const photographedLabel = event.move ?? event.item ?? event.ability;
          const key = filmed && event.name === "switch_observed" && event.action === "send_out"
            ? textKey([event.name, event.action, event.subjects.join("|"), event.side].join(":"))
            : filmed && photographedLabel
            ? [event.name, event.action, textKey(photographedLabel)].join(":")
            : eventKey(event);
          const prior = candidates.get(key);
          if (prior && Boolean(prior.ocrCorrection) !== Boolean(event.ocrCorrection)) {
            if (!event.ocrCorrection) candidates.set(key, event);
            continue;
          }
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
        const seen = sightings.get(key) ?? { started: time, count: 0, lastEvidenceAt: -Infinity, exactCount: 0, directContextCount: 0, identities: new Map() };
        if (time - seen.lastEvidenceAt < minEvidenceSpacing) continue;
        seen.lastEvidenceAt = time;
        seen.count++;
        if (!event.approximateContext) seen.directContextCount++;
        if (event.ocrCorrection) {
          seen.corrected ??= { correction: event.ocrCorrection, detail: event.detail };
        } else {
          seen.exactCount++;
        }
        if (event.actor) {
          const identity = textKey(event.actor);
          seen.identities.set(identity, (seen.identities.get(identity) ?? 0) + 1);
        }
        sightings.set(key, seen);
        // Item patterns require an explicit subject/effect and item name.
        const required = event.name === "item_observed" ? 2 : 3;
        if (seen.exactCount < required && seen.count < Math.max(3, required)) continue;
        if (seen.exactCount < required) {
          event.ocrCorrection = seen.corrected.correction;
          event.detail = seen.corrected.detail;
        } else {
          delete event.ocrCorrection;
        }
        for (const subject of event.subjects ?? []) seenSubjects.set(textKey(subject), subject);
        active = key;
        lastActive = time;
        sightings.clear();
        delete event.ambiguousActor;
        delete event.approximateContext;
        if (seen.directContextCount < required) event.ocrContext = "fragmented";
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
