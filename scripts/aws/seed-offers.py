#!/usr/bin/env python3
"""Seed the meridian-offers DynamoDB table — the live partner offers behind
optional op slots (next-best-offer). Scoped (institution, operation, slot):
an optional surfaces to the client only when an active offer row stands
behind it — otherwise the slot defaults silently.

usage: python3 seed-offers.py   (idempotent — put_item overwrites by offer_id)
requires: boto3, AWS creds for account 000000000000 / us-east-1
"""
import boto3

TABLE = "meridian-offers"
ddb = boto3.resource("dynamodb", region_name="us-east-1")

OFFERS = [
    {
        "offer_id": "OFR-CABIN-GRU-GIG",
        "institution": "inst-meridian-bank",
        "operation": "flightBooking",
        "slot": "cabin_class",
        "offer_ativa": True,
        "offer_label_en": "Business cabin open on the São Paulo–Rio de Janeiro route this month",
        "offer_label_pt": "Cabine executiva disponível na rota São Paulo–Rio de Janeiro este mês",
    },
    {
        "offer_id": "OFR-VCLASS-GVA",
        "institution": "inst-meridian-bank",
        "operation": "transferBooking",
        "slot": "vehicle_tier",
        "offer_ativa": True,
        "offer_label_en": "Mercedes V-Class upgrade available in Geneva at goodwill rate",
        "offer_label_pt": "Upgrade para Mercedes V-Class disponível em Genebra a tarifa de goodwill",
    },
    {
        "offer_id": "OFR-INS-PREMIUM",
        "institution": "inst-aurora-card",
        "operation": "travelInsurance",
        "slot": "coverage_tier",
        "offer_ativa": True,
        "offer_label_en": "Premium coverage tier at preferred partner rate",
        "offer_label_pt": "Cobertura premium a tarifa preferencial do parceiro",
    },
]


def ensure_table():
    names = {t.name for t in ddb.tables.all()}
    if TABLE in names:
        return ddb.Table(TABLE)
    table = ddb.create_table(
        TableName=TABLE,
        KeySchema=[{"AttributeName": "offer_id", "KeyType": "HASH"}],
        AttributeDefinitions=[{"AttributeName": "offer_id", "AttributeType": "S"}],
        BillingMode="PAY_PER_REQUEST",
    )
    table.wait_until_exists()
    return table


if __name__ == "__main__":
    t = ensure_table()
    for o in OFFERS:
        t.put_item(Item=o)
        print("seeded", o["offer_id"], "->", o["institution"], o["operation"], o["slot"])
