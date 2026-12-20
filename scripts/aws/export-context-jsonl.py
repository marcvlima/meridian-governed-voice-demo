#!/usr/bin/env python3
"""Export meridian context tables (DynamoDB -> JSONL on S3) and refresh the
Glue table definitions under `meridian_context` so the AWS Context
GLUE_DATA_CATALOG connection serves them via ExecuteSql.

personas / accounts : full-rewrite source — single latest.json
ledger            : append-friendly — writes add wb-*.json files; this script
                    writes seed-<date>.json (wipe prefix first for a clean reset)

usage: python3 export-context-jsonl.py
requires: boto3, AWS creds for account 000000000000 / us-east-1
"""
import json
import datetime

import boto3

REGION = "us-east-1"
BUCKET = "meridian-context-demo-000000000000"
DB = "meridian_context"

# Per-institution alçada — provisioned from data/institutions/*.extract.json
FX_AUTHORITY_BY_INSTITUTION = {
    "inst-meridian-bank": 250000,
    "inst-aurora-card": 75000,
}

ddb = boto3.resource("dynamodb", region_name=REGION)
s3 = boto3.client("s3", region_name=REGION)
glue = boto3.client("glue", region_name=REGION)


def num(v):
    if isinstance(v, float) and v == int(v):
        return int(v)
    try:
        from decimal import Decimal
        if isinstance(v, Decimal):
            return int(v) if v == int(v) else float(v)
    except ImportError:
        pass
    return v


def jl(rows):
    return "\n".join(json.dumps({k: num(v) for k, v in r.items()}) for r in rows) + "\n"


def export_personas():
    rows = []
    today = datetime.date.today().isoformat()
    for it in ddb.Table("meridian-personas").scan()["Items"]:
        doc = json.loads(it["doc"])
        tier = doc.get("private_tier") or {}
        future = sum(1 for leg in (doc.get("itinerary") or []) if (leg.get("date") or "") >= today)
        rows.append({
            "persona_id": it["persona_id"],
            "display_name": doc.get("display_name"),
            "alias": doc.get("alias"),
            "requires_alias": bool(doc.get("requires_alias")),
            "segment": doc.get("segment"),
            "preferred_language": (doc.get("preferences") or {}).get("language"),
            "fx_authority_limit_usd": doc.get("fx_authority_limit_usd", 0),
            "private_tier": tier.get("tier_id"),
            "annual_mcb_quota": tier.get("annual_mcb_quota", 0),
            "goodwill_budget_annual_usd": tier.get("goodwill_budget_annual_usd", 0),
            "future_trip_count": future,
            "doc": it["doc"],
        })
    s3.put_object(Bucket=BUCKET, Key="jsonl/meridian-personas/latest.json", Body=jl(rows))
    return len(rows)


def export_accounts():
    rows = []
    for it in ddb.Table("meridian-accounts").scan()["Items"]:
        rows.append({
            "persona_id": it["persona_id"],
            "account_id": it["account_id"],
            "label": it.get("label"),
            "settlement": it.get("settlement"),
            "balance_usd": num(it["balance_usd"]),
            "currency": it.get("currency", "USD"),
            "fx_authority_limit_usd": FX_AUTHORITY_BY_INSTITUTION.get(it.get("label"), 0),
        })
    s3.put_object(Bucket=BUCKET, Key="jsonl/meridian-accounts/latest.json", Body=jl(rows))
    return len(rows)


def export_ledger():
    rows = [{k: num(v) for k, v in it.items()} for it in ddb.Table("meridian-ledger").scan()["Items"]]
    s3.put_object(Bucket=BUCKET, Key=f"jsonl/meridian-ledger/seed-{datetime.date.today().isoformat()}.json", Body=jl(rows))
    return len(rows)


def export_offers():
    rows = [{k: num(v) for k, v in it.items()} for it in ddb.Table("meridian-offers").scan()["Items"]]
    s3.put_object(Bucket=BUCKET, Key="jsonl/meridian-offers/latest.json", Body=jl(rows))
    return len(rows)


COLUMNS = {
    "meridian_personas": [("persona_id", "string"), ("display_name", "string"), ("alias", "string"),
                          ("requires_alias", "boolean"), ("segment", "string"), ("preferred_language", "string"),
                          ("fx_authority_limit_usd", "bigint"), ("private_tier", "string"),
                          ("annual_mcb_quota", "int"), ("goodwill_budget_annual_usd", "bigint"),
                          ("future_trip_count", "int"), ("doc", "string")],
    "meridian_accounts": [("persona_id", "string"), ("account_id", "string"), ("label", "string"),
                          ("settlement", "string"), ("balance_usd", "double"), ("currency", "string"),
                          ("fx_authority_limit_usd", "bigint")],
    "meridian_ledger": [("entry_id", "string"), ("persona_id", "string"), ("ts", "string"),
                        ("kind", "string"), ("amount_usd", "double"), ("detail", "string"),
                        ("op_id", "string"), ("institution", "string")],
    "meridian_offers": [("offer_id", "string"), ("institution", "string"), ("operation", "string"),
                        ("slot", "string"), ("offer_ativa", "boolean"),
                        ("offer_label_en", "string"), ("offer_label_pt", "string")],
}


def recreate_table(name, cols):
    loc = f"s3://{BUCKET}/jsonl/{name.replace('_', '-')}/"
    try:
        glue.delete_table(DatabaseName=DB, Name=name)
    except Exception:
        pass
    glue.create_table(DatabaseName=DB, TableInput={
        "Name": name,
        "Description": "Meridian context — governed source (JSONL)",
        "TableType": "EXTERNAL_TABLE",
        "Parameters": {"classification": "json", "EXTERNAL": "TRUE"},
        "StorageDescriptor": {
            "Columns": [{"Name": c, "Type": t} for c, t in cols],
            "Location": loc,
            "InputFormat": "org.apache.hadoop.mapred.TextInputFormat",
            "OutputFormat": "org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat",
            "SerdeInfo": {
                # NOTE: AWS Context ExecuteSql only supports the openx serde,
                # NOT org.apache.hive.hcatalog.data.JsonSerDe.
                "SerializationLibrary": "org.openx.data.jsonserde.JsonSerDe",
                "Parameters": {"serialization.format": "1"},
            },
        }})
    return loc


if __name__ == "__main__":
    print("personas:", export_personas())
    print("accounts:", export_accounts())
    print("ledger:", export_ledger())
    print("offers:", export_offers())
    for name, cols in COLUMNS.items():
        print("recreated", name, "->", recreate_table(name, cols))
