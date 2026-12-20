#!/usr/bin/env python3
"""JSON ontology → Turtle, in the exact shape AWS Context's ontology import
accepts (verified live: meridian-ontology-v140.ttl → ont-0594c4fd).

Usage: python3 ontology-to-turtle.py [json-path] > ontology.ttl
"""
import json
import re
import sys

XSD = {"string": "xsd:string", "number": "xsd:integer", "boolean": "xsd:boolean", "array": "xsd:string"}


def camel(s: str) -> str:
    parts = re.split(r"[_\-\s]+", s)
    return parts[0].lower() + "".join(p.capitalize() for p in parts[1:])


def esc(s: str) -> str:
    return s.replace("\\", "\\\\").replace('"', '\\"')


def main() -> None:
    path = sys.argv[1] if len(sys.argv) > 1 else "data/ontology/meridian-travel-ontology.json"
    o = json.load(open(path))
    out = [
        "@prefix meridian: <https://example.com/meridian-demo/ontology#> .",
        "@prefix owl: <http://www.w3.org/2002/07/owl#> .",
        "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .",
        "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
        "@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .",
        "",
        "meridian:Ontology a owl:Ontology ;",
        '    rdfs:label "%s" ;' % o["ontology_id"],
        '    rdfs:comment "%s" ;' % esc(o.get("description", "")),
        '    owl:versionInfo "%s" .' % o["version"],
        "",
    ]
    for e in o["entities"]:
        out.append(f'meridian:{e["name"]} a owl:Class ;')
        out.append(f'    rdfs:label "{e["name"]}" ;')
        out.append(f'    meridian:entityKey "{e["key"]}" ;')
        out.append(f'    rdfs:comment "{esc(e.get("description", ""))}" .')
        out.append("")
        for a in e.get("attributes", []):
            prop = camel(e["name"] + "_" + a["name"])
            rng = XSD.get(a.get("type", "string"), "xsd:string")
            out.append(f'meridian:{prop} a owl:DatatypeProperty ;')
            out.append(f'    rdfs:domain meridian:{e["name"]} ;')
            out.append(f'    rdfs:range {rng} ;')
            out.append(f'    rdfs:label "{a["name"]}" ;')
            tail = f'    rdfs:comment "{esc(a["name"])}"'
            if a.get("sensitive"):
                out.append(tail + " ;")
                out.append('    meridian:sensitive "true" .')
            else:
                out.append(tail + " .")
            out.append("")
    for r in o["relationships"]:
        prop = camel(r["from"] + "_" + r["name"] + "_" + r["to"])
        out.append(f'meridian:{prop} a owl:ObjectProperty ;')
        out.append(f'    rdfs:domain meridian:{r["from"]} ;')
        out.append(f'    rdfs:range meridian:{r["to"]} ;')
        out.append(f'    rdfs:label "{r["name"]}" ;')
        out.append(f'    rdfs:comment "{esc(r.get("description", ""))}" .')
        out.append("")
    sys.stdout.write("\n".join(out))


if __name__ == "__main__":
    main()
