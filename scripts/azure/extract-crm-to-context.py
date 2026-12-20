#!/usr/bin/env python3
"""Extraction job — Azure CRM (Cosmos) → AWS Context (DynamoDB).

Reads the CRM contact documents, maps them to the context-layer records
(persona profile doc + relationship edges) and writes them to the DynamoDB
tables backing the AwsContextAdapter REST surface.

Usage:
  AZURE_COSMOS_ENDPOINT=... AZURE_COSMOS_KEY=... python3 scripts/azure/extract-crm-to-context.py
Requires aws CLI credentials for DynamoDB writes (region us-east-1).
"""

import json
import os
import subprocess
import sys
import tempfile

from azure.cosmos import CosmosClient

REGION = "us-east-1"
PERSONAS_TABLE = "meridian-personas"
EDGES_TABLE = "meridian-context-edges"


def edges_for(p: dict) -> list[dict]:
    pid = p["contact_id"]
    out = [(pid, "BELONGS_TO#PrivateTier", p["segment"])]
    if p.get("alias_required"):
        out.append((pid, "HAS_PRIVACY_RULE#alias", p["preferred_alias"]))
    for m in p.get("medical_alerts", []):
        out.append((pid, f"HAS_MEDICAL_RESTRICTION#{m['type']}", m["description"]))
    for a in p.get("affinities", []):
        out.append((pid, f"HAS_AFFINITY#{a}", a))
    for it in p.get("itinerary", []):
        out.append((pid, f"HAS_ITINERARY#{it['entry_id']}", f"{it['city']}|{it['date']}|{it['purpose']}"))
    metric_names = {
        "money_can_buy_quota": "Cota_MoneyCantBuy_Disponivel",
        "goodwill_annual_usd": "Saldo_Goodwill_Anual",
        "liquidity_d0_usd": "Liquidez_Imediata_D0",
        "fx_authority_limit_usd": "Fx_Authority_Limit",
    }
    for name, mm in p.get("eligibility", {}).items():
        label = metric_names.get(name, name)
        if isinstance(mm, dict) and "value" in mm:
            out.append((pid, f"HAS_GOVERNED_METRIC#{label}", json.dumps(mm)))
        else:
            out.append((pid, f"HAS_GOVERNED_METRIC#{label}", json.dumps({"value": mm, "unit": "USD"})))
    return [{"src": {"S": s}, "rel_target": {"S": rt}, "label": {"S": lbl}} for s, rt, lbl in out]


def aws_batch(table: str, items: list[dict]) -> None:
    for i in range(0, len(items), 25):
        req = {table: [{"PutRequest": {"Item": it}} for it in items[i : i + 25]]}
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump(req, fh)
            path = fh.name
        r = subprocess.run(
            ["aws", "dynamodb", "batch-write-item", "--request-items", f"file://{path}", "--region", REGION],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            raise SystemExit(f"batch-write failed: {r.stderr[:400]}")


def to_persona_profile(c: dict) -> dict:
    """CRM contact → PersonaProfile projection served by the semantic layer."""
    return {
        "persona_id": c["contact_id"],
        "data_classification": "synthetic_fictional_demo",
        "display_name": c["preferred_alias"] or c["full_name"].split()[0],
        "civil_name": c["full_name"],
        "alias": c["preferred_alias"],
        "requires_alias": c["alias_required"],
        "segment": c["segment"],
        "nationality": c.get("nationality"),
        "medical_alerts": c["medical_alerts"],
        "preferences": {
            "language": c["relationship"]["language"],
            "tone": c["preferences"]["tone"],
            "dietary": c["preferences"]["dietary"],
            "seating": c["preferences"]["seating"],
            "contact_channel": c["relationship"]["preferred_channel"],
        },
        "affinities": c["affinities"],
        "itinerary": c["itinerary"],
        "metrics": {
            "Cota_MoneyCantBuy_Disponivel": c["eligibility"]["money_can_buy_quota"],
            "Saldo_Goodwill_Anual": c["eligibility"]["goodwill_annual_usd"],
            "Liquidez_Imediata_D0": c["eligibility"]["liquidity_d0_usd"],
        },
        "fx_authority_limit_usd": c["eligibility"]["fx_authority_limit_usd"],
        "institution_role": c.get("institution_role", "bank"),
        "private_tier": c.get("private_tier", {}),
    }


def main() -> int:
    client = CosmosClient(os.environ["AZURE_COSMOS_ENDPOINT"], credential=os.environ["AZURE_COSMOS_KEY"])
    ct = client.get_database_client("meridian-crm").get_container_client("clients")
    contacts = list(ct.query_items("SELECT * FROM c", enable_cross_partition_query=True))
    persona_items = [
        {
            "persona_id": {"S": c["contact_id"]},
            "doc": {"S": json.dumps(to_persona_profile(c))},
            "source": {"S": c["source_system"]},
            "crm_doc": {"S": json.dumps(c)},
        }
        for c in contacts
    ]
    edge_items = [it for c in contacts for it in edges_for(c)]
    aws_batch(PERSONAS_TABLE, persona_items)
    aws_batch(EDGES_TABLE, edge_items)
    print(f"extracted {len(persona_items)} contacts → {PERSONAS_TABLE}; {len(edge_items)} edges → {EDGES_TABLE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
