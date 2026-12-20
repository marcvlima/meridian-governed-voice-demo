import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPersonaProfile, type PersonaProfile } from "./types.js";

const DEFAULT_PERSONA_DIR = fileURLToPath(
  new URL("../../data/personas/", import.meta.url),
);

/** Loads and validates all fictitious persona fixtures from data/personas/. [FR9] */
export function loadPersonas(dir: string = DEFAULT_PERSONA_DIR): PersonaProfile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  return files.map((file) => {
    const raw: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
    assertPersonaProfile(raw);
    return raw;
  });
}

export function loadPersona(
  personaId: string,
  dir: string = DEFAULT_PERSONA_DIR,
): PersonaProfile {
  const persona = loadPersonas(dir).find((p) => p.persona_id === personaId);
  if (!persona) throw new Error(`unknown persona_id: ${personaId}`);
  return persona;
}
