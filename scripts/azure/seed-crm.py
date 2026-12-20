#!/usr/bin/env python3
"""Seed the Meridian CRM simulation (Cosmos DB free tier).

Creates Dynamics-style Contact documents for the eligible Meridian clients
in the `meridian-crm.clients` container, derived from data/personas/*.json
plus the relationship fields a real CRM carries (private banker, eligibility,
consent/alias rules, recent interactions).

Usage:
  AZURE_COSMOS_ENDPOINT=https://<acct>.documents.azure.com:443/ \
  AZURE_COSMOS_KEY=<key> python3 scripts/azure/seed-crm.py
"""

import glob
import json
import os
import sys

from azure.cosmos import CosmosClient

DB = "meridian-crm"
CONTAINER = "clients"

BANKERS = {
    "P-001": {"name": "Helena Vasconcellos", "since": "2019-03-11"},
    "P-002": {"name": "Ricardo Tavares", "since": "2021-07-02"},
    "P-003": {"name": "Helena Vasconcellos", "since": "2023-01-19"},
    "P-004": {"name": "Marcos Duarte", "since": "2020-11-30"},
}

INTERACTIONS = {
    "P-001": [
        {"date": "2025-12-02", "channel": "voice-private-app", "subject": "Geneva travel notice + FX prep"},
        {"date": "2025-11-18", "channel": "private-banker", "subject": "Annual portfolio review"},
    ],
    "P-002": [{"date": "2025-12-05", "channel": "voice-private-app", "subject": "Miami lounge request"}],
    "P-003": [{"date": "2025-10-30", "channel": "private-banker", "subject": "Goodwill budget planning"}],
    "P-004": [{"date": "2025-11-22", "channel": "voice-private-app", "subject": "Transfer booking — São Paulo"}],
}


def contact_doc(p: dict) -> dict:
    pid = p["persona_id"]
    return {
        "id": f"contact-{pid.lower()}",
        "contact_id": pid,
        "record_type": "contact",
        "data_classification": "synthetic_fictional_demo",
        "source_system": "meridian-crm-sim",
        "full_name": p["civil_name"],
        "preferred_alias": p["alias"],
        "alias_required": p["requires_alias"],
        "segment": p["segment"],
        "nationality": p.get("nationality"),
        "relationship": {
            "private_banker": BANKERS.get(pid, {}),
            "preferred_channel": p["preferences"]["contact_channel"],
            "language": p["preferences"]["language"],
        },
        "institution_role": p.get("institution_role", "bank"),
        "private_tier": p.get("private_tier", {}),
        "eligibility": {
            "money_can_buy_quota": p["metrics"]["Cota_MoneyCantBuy_Disponivel"],
            "goodwill_annual_usd": p["metrics"]["Saldo_Goodwill_Anual"],
            "liquidity_d0_usd": p["metrics"]["Liquidez_Imediata_D0"],
            "fx_authority_limit_usd": p["fx_authority_limit_usd"],
        },
        "affinities": p["affinities"],
        "medical_alerts": p["medical_alerts"],
        "preferences": {
            "dietary": p["preferences"]["dietary"],
            "seating": p["preferences"]["seating"],
            "tone": p["preferences"]["tone"],
        },
        "itinerary": p["itinerary"],
        "recent_interactions": INTERACTIONS.get(pid, []),
        "consent": {
            "external_arrangements_use_alias": p["requires_alias"],
            "voice_private_app_opted_in": True,
        },
    }


def main() -> int:
    endpoint = os.environ["AZURE_COSMOS_ENDPOINT"]
    key = os.environ["AZURE_COSMOS_KEY"]
    client = CosmosClient(endpoint, credential=key)
    container = client.get_database_client(DB).get_container_client(CONTAINER)
    for f in sorted(glob.glob("data/personas/*.json")):
        p = json.load(open(f))
        doc = contact_doc(p)
        container.upsert_item(doc)
        print(f"upserted {doc['contact_id']} — {doc['preferred_alias']} ({doc['segment']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
