// Keep a single literal payload in the existing task goal. Split only at
// the first reserved line so trailing whitespace and embedded delimiters survive.
const separator = "\n\n[FORM_TEXT]\n";

export function packGoal(instructions: string, formText: string): string {
  if (instructions.includes(separator)) throw new Error("Reserved FORM_TEXT delimiter in instructions");
  const value = formText ? instructions + separator + formText : instructions;
  if (value.length > 4000) throw new Error("Browser goal and draft exceed 4000 UTF-16 units. Do not truncate or submit a partial draft.");
  return value;
}

export function unpackGoal(goal: string) {
  const index = goal.indexOf(separator);
  return index < 0
    ? { instructions: goal, formText: "" }
    : { instructions: goal.slice(0, index), formText: goal.slice(index + separator.length) };
}
