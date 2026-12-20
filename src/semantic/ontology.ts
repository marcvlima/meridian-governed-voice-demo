import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GOVERNED_METRICS, type GovernedMetricName } from "../data/types.js";

/**
 * Ontology loader/validator — the declarative entity/relationship contract
 * (data/ontology/meridian-travel-ontology.json) that every governed metric
 * lookup resolves through. Import-ready for AWS Context; locally enforced
 * with identical semantics so the swap stays config-only.
 *
 * FAIL-FAST: an invalid ontology aborts startup — a semantic layer that
 * cannot resolve its governed metrics through the declared model must never
 * serve ad-hoc answers.
 */

export interface OntologyEntity {
  name: string;
  key: string;
  description?: string;
  attributes?: { name: string; type: string; required?: boolean }[];
}

export interface OntologyRelationship {
  name: string;
  from: string;
  to: string;
  multiplicity?: string;
  description?: string;
}

export interface OntologyMetric {
  name: string;
  /** Entity that owns the metric's source attributes. */
  entity: string;
  unit: string;
  /**
   * Alternating [entity, relationship, entity, …] chain anchored at "Client"
   * — the hops a persona lookup walks to reach the owning entity.
   */
  resolution_path: string[];
  /** Explicit derivation contract — how the metric value is computed. */
  derivation: string;
  description?: string;
}

export interface TravelOntology {
  ontology_id: string;
  version: string;
  namespace?: string;
  description?: string;
  entities: OntologyEntity[];
  relationships: OntologyRelationship[];
  metrics: OntologyMetric[];
}

export class OntologyError extends Error {
  constructor(message: string) {
    super(`invalid ontology: ${message}`);
    this.name = "OntologyError";
  }
}

export const DEFAULT_ONTOLOGY_PATH = fileURLToPath(
  new URL("../../data/ontology/meridian-travel-ontology.json", import.meta.url),
);

const REQUIRED_ENTITIES = [
  "Client",
  "PrivateTier",
  "AccountLiquidity",
  "TravelItinerary",
  "PartnerExperience",
  "MedicalRestriction",
  "PrivacyPreference",
] as const;

const REQUIRED_RELATIONSHIPS = [
  "BELONGS_TO",
  "HAS_PRIVACY_RULE",
  "HAS_MEDICAL_RESTRICTION",
  "HAS_AFFINITY",
  "MATCHES_EXPERIENCE",
] as const;

/** Does a declared relationship connect the two entities (either direction)? */
function hasEdge(
  ontology: TravelOntology,
  relName: string,
  a: string,
  b: string,
): boolean {
  return ontology.relationships.some(
    (r) =>
      r.name === relName &&
      ((r.from === a && r.to === b) || (r.from === b && r.to === a)),
  );
}

export function validateOntology(raw: unknown): asserts raw is TravelOntology {
  if (typeof raw !== "object" || raw === null) {
    throw new OntologyError("document is not an object");
  }
  const o = raw as Record<string, unknown>;
  if (typeof o["ontology_id"] !== "string" || !o["ontology_id"]) {
    throw new OntologyError("missing ontology_id");
  }
  if (!Array.isArray(o["entities"]) || !Array.isArray(o["relationships"]) || !Array.isArray(o["metrics"])) {
    throw new OntologyError("entities, relationships and metrics must be arrays");
  }
  const onto = raw as TravelOntology;

  const entityNames = new Set(onto.entities.map((e) => e.name));
  for (const required of REQUIRED_ENTITIES) {
    if (!entityNames.has(required)) {
      throw new OntologyError(`missing required entity: ${required}`);
    }
  }
  for (const e of onto.entities) {
    if (!e.name || !e.key) {
      throw new OntologyError(`entity missing name/key: ${JSON.stringify(e)}`);
    }
  }

  const relNames = new Set(onto.relationships.map((r) => r.name));
  for (const required of REQUIRED_RELATIONSHIPS) {
    if (!relNames.has(required)) {
      throw new OntologyError(`missing required relationship: ${required}`);
    }
  }
  for (const r of onto.relationships) {
    if (!entityNames.has(r.from) || !entityNames.has(r.to)) {
      throw new OntologyError(
        `relationship ${r.name} references unknown entity (${r.from} → ${r.to})`,
      );
    }
  }

  // Every governed metric the codebase consumes must be declared, well-formed
  // and resolvable from the Client anchor through declared relationships.
  const metricNames = new Set(onto.metrics.map((m) => m.name));
  for (const name of GOVERNED_METRICS) {
    if (!metricNames.has(name)) {
      throw new OntologyError(`governed metric not declared: ${name}`);
    }
  }
  for (const m of onto.metrics) {
    if (!entityNames.has(m.entity)) {
      throw new OntologyError(`metric ${m.name} owned by unknown entity ${m.entity}`);
    }
    if (!m.unit || typeof m.derivation !== "string" || m.derivation.trim() === "") {
      throw new OntologyError(`metric ${m.name} missing unit or explicit derivation`);
    }
    const path = m.resolution_path;
    if (!Array.isArray(path) || path.length < 3 || path.length % 2 === 0) {
      throw new OntologyError(
        `metric ${m.name} resolution_path must be an odd-length chain [entity, rel, entity, …]`,
      );
    }
    if (path[0] !== "Client") {
      throw new OntologyError(
        `metric ${m.name} resolution_path must anchor at Client (persona lookups start there)`,
      );
    }
    for (let i = 0; i + 2 < path.length; i += 2) {
      const from = path[i]!;
      const rel = path[i + 1]!;
      const to = path[i + 2]!;
      if (!entityNames.has(from) || !entityNames.has(to)) {
        throw new OntologyError(
          `metric ${m.name} resolution_path references unknown entity (${from} → ${to})`,
        );
      }
      if (!hasEdge(onto, rel, from, to)) {
        throw new OntologyError(
          `metric ${m.name} resolution_path hop ${from} -[${rel}]-> ${to} not declared in relationships`,
        );
      }
    }
    const terminal = path[path.length - 1]!;
    if (terminal !== m.entity) {
      throw new OntologyError(
        `metric ${m.name} resolution_path terminates at ${terminal}, expected owning entity ${m.entity}`,
      );
    }
  }
}

/** Load + validate the declarative ontology — throws OntologyError (fail-fast). */
export function loadOntology(
  path: string = DEFAULT_ONTOLOGY_PATH,
): TravelOntology {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new OntologyError(
      `cannot load ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  validateOntology(raw);
  return raw;
}

/**
 * Resolve a governed metric through the entity/relationship model. Throws
 * OntologyError if the metric is not declared or its resolution path cannot
 * be walked from the Client anchor.
 */
export function resolveMetric(
  ontology: TravelOntology,
  name: GovernedMetricName,
): OntologyMetric {
  const metric = ontology.metrics.find((m) => m.name === name);
  if (!metric) {
    throw new OntologyError(`metric '${name}' not declared in ${ontology.ontology_id}`);
  }
  for (let i = 0; i + 2 < metric.resolution_path.length; i += 2) {
    const from = metric.resolution_path[i]!;
    const rel = metric.resolution_path[i + 1]!;
    const to = metric.resolution_path[i + 2]!;
    if (!hasEdge(ontology, rel, from, to)) {
      throw new OntologyError(
        `metric ${name} unresolvable: hop ${from} -[${rel}]-> ${to} not declared`,
      );
    }
  }
  return metric;
}
