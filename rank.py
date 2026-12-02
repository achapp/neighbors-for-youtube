"""Rank the channels in a file from collect.py. Uses no quota, so rerun it as often as you like.

Usage:
    python rank.py data-SomeCreator.json [--people equal|pie] [--size none|sqrt|full] [--min 2] [--top 20]
"""
import argparse
import datetime
import json
import math
import sys
from collections import defaultdict

# ---- The math. Change whatever you like here. ----


def person_weight(how, number_of_subs):
    """How much one person's follow counts."""
    if how == "pie":
        return 1 / number_of_subs   # everyone has 1 vote, split across everyone they follow
    return 1                        # equal: every follow counts as 1


def size_penalty(how, subscribers):
    """What a channel's votes are divided by, so huge channels don't win for being huge."""
    subscribers = max(subscribers, 1000)   # otherwise a channel with 5 subscribers beats everything
    if how == "full":
        return subscribers
    if how == "sqrt":
        return math.sqrt(subscribers)
    return 1


# --------------------------------------------------


def rank(data, people="pie", size="sqrt", minimum=2):
    votes, fans = defaultdict(float), defaultdict(int)
    for subs in data["people"]:
        for channel in subs:
            votes[channel] += person_weight(people, len(subs))
            fans[channel] += 1
    rows = []
    for channel, vote in votes.items():
        info = data["channels"][channel]
        if fans[channel] < minimum or channel in data["source_channels"]:
            continue
        if info["subscribers"] is None and size != "none":
            continue   # size hidden or missing, so it can't be adjusted
        rows.append((vote / size_penalty(size, info["subscribers"] or 0), fans[channel], info))
    return sorted(rows, key=lambda r: (-r[0], r[2]["name"]))


def main():
    sys.stdout.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description="Rank channels from collect.py.")
    ap.add_argument("file")
    ap.add_argument("--people", choices=["equal", "pie"], default="pie",
                    help="equal: every follow counts as 1. pie: each person has 1 vote, split across their subs (default)")
    ap.add_argument("--size", choices=["none", "sqrt", "full"], default="sqrt",
                    help="divide by nothing, by the square root of the channel's subscribers (default), or by all of them")
    ap.add_argument("--min", type=int, default=2, help="fewest people who must follow a channel (default 2)")
    ap.add_argument("--top", type=int, default=20)
    args = ap.parse_args()
    with open(args.file, encoding="utf-8") as f:
        data = json.load(f)
    age = (datetime.date.today() - datetime.date.fromisoformat(data["collected"])).days
    if age >= 30:
        print(f"This data is {age} days old. YouTube's rules say to delete it or collect it again.\n")

    rows = rank(data, args.people, args.size, args.min)[:args.top]
    if not rows:
        sys.exit("No channels left. Try --min 1.")
    print(f"{len(data['people'])} people, --people {args.people} --size {args.size} --min {args.min}\n")
    print("     Followed by  Subscribers  Channel")
    for i, (_, fans, info) in enumerate(rows, 1):
        size = "unknown" if info["subscribers"] is None else f"{info['subscribers']:,}"
        print(f"{i:3}. {fans:>11}  {size:>11}  {info['name']}")


if __name__ == "__main__":
    main()
