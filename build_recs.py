"""Rank channels across all data-*.json files and write the list the extension shows.

Usage:
    python build_recs.py [--top 100] [--min 5]

Writes extension/recs.js, the pool the extension draws from. Uses no quota.
"""
import argparse
import glob
import json
import os

from rank import rank


def merged():
    data = {"people": [], "channels": {}, "source_channels": []}
    for path in sorted(glob.glob("data-*.json")):
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        data["people"] += d["people"]
        data["source_channels"] += d["source_channels"]
        for cid, info in d["channels"].items():
            if cid not in data["channels"] or info["subscribers"] is not None:
                data["channels"][cid] = info
    return data


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--top", type=int, default=100)
    ap.add_argument("--min", type=int, default=5)
    args = ap.parse_args()
    data = merged()
    id_of = {id(info): cid for cid, info in data["channels"].items()}
    rows = rank(data, "equal", "sqrt", args.min)[:args.top]
    recs = [{"id": id_of[id(info)], "name": info["name"], "subscribers": info["subscribers"],
             "fans": fans, "score": round(score, 6)}
            for score, fans, info in rows]
    os.makedirs("extension", exist_ok=True)
    with open("extension/recs.js", "w", encoding="utf-8") as f:
        f.write("// Made by build_recs.py. Rerun it instead of editing this.\nconst RECS = ")
        json.dump({"people": len(data["people"]), "channels": recs}, f, ensure_ascii=False, indent=1)
        f.write(";\n")
    print(f"{len(data['people'])} people. Wrote {len(recs)} channels to extension/recs.js")
    for r in recs[:15]:
        print(f"  {r['fans']:>3} fans  {r['name']}")


if __name__ == "__main__":
    main()
