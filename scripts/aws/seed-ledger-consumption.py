#!/usr/bin/env python3
"""Seed the governed consumption history into meridian-ledger so live-derived
metrics match the persona fixtures' remaining balances (private_tier budget
minus consumption = fixture `metrics`).

Also fixes the P-101 card account `label` so the inst-aurora-card registo
resolves its alçada/liquidity via the registo-scoped SQL.

usage: python3 seed-ledger-consumption.py
"""
import boto3
from decimal import Decimal

REGION = "us-east-1"
ddb = boto3.resource("dynamodb", region_name=REGION)

# (persona, exclusive_reservation count, goodwill_debit total)
CONSUMPTION = [
    ("P-001", 3, Decimal("320000")),
    ("P-002", 3, Decimal("58000")),
    ("P-003", 3, Decimal("142000")),
    ("P-004", 2, Decimal("45000")),
]

ledger = ddb.Table("meridian-ledger")

for persona, redemptions, goodwill in CONSUMPTION:
    for i in range(redemptions):
        ts = f"2026-09-{10 + i:02d}T19:00:00.000Z"
        op_id = f"seed-mcb-{persona}-{i + 1}"
        ledger.put_item(Item={
            "entry_id": f"{ts}#{op_id}",
            "persona_id": persona,
            "ts": ts,
            "kind": "exclusive_reservation",
            "amount_usd": Decimal("0"),
            "detail": f"Money-can't-buy experience redeemed under annual quota ({i + 1}/{redemptions})",
            "op_id": op_id,
            "institution": "inst-meridian-bank",
        })
    if goodwill > 0:
        ts = "2026-10-01T12:00:00.000Z"
        op_id = f"seed-goodwill-{persona}"
        ledger.put_item(Item={
            "entry_id": f"{ts}#{op_id}",
            "persona_id": persona,
            "ts": ts,
            "kind": "goodwill_debit",
            "amount_usd": goodwill,
            "detail": f"Goodwill spend YTD — client gestures and compensations ({goodwill} USD)",
            "op_id": op_id,
            "institution": "inst-meridian-bank",
        })
    print(f"{persona}: +{redemptions} exclusive_reservation, +{goodwill} goodwill_debit")

# P-101 card account — tag with the card_company institution so the
# registo-scoped SQL (a."label" = institution_id) resolves it.
accounts = ddb.Table("meridian-accounts")
accounts.update_item(
    Key={"persona_id": "P-101", "account_id": "acc-card-usd-d0"},
    UpdateExpression="SET #l = :v",
    ExpressionAttributeNames={"#l": "label"},
    ExpressionAttributeValues={":v": "inst-aurora-card"},
)
print("P-101 acc-card-usd-d0 label → inst-aurora-card")
