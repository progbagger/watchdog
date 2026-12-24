const start = String.raw`(?:^|[\s([{"'])@`;
const handle = String.raw`[\p{L}\p{N}_:-]`;

export function withHandles(skills) {
  const taken = new Set();
  return skills.map(skill => {
    const base = (skill.mention ?? skill.label).toLowerCase().replace(/[^\p{L}\p{N}_:-]+/gu, "-") || "skill";
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = `${base}-${suffix}`;
    taken.add(name);
    return { ...skill, handle: name };
  });
}

export function mentionedHandles(text) {
  return Array.from(text.matchAll(new RegExp(`${start}(${handle}+)`, "gu")), match => match[1].toLowerCase());
}

export function mentionAt(text, caret) {
  const match = text.slice(0, caret).match(new RegExp(`${start}(${handle}*)$`, "u"));
  if (!match) return null;
  const suffix = text.slice(caret).match(new RegExp(`^${handle}*`, "u"))[0];
  return { start: caret - match[1].length - 1, end: caret + suffix.length, query: match[1].toLowerCase() };
}
