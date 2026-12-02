"""Download commenters' public subscriptions once, so rank.py can do math on them for free.

Usage:
    python collect.py "@SomeCreator" [more creators or videos] [--people 500] [--max-units 400]

Saves data-SomeCreator.json: one list of channels per person, plus each channel's
name, and its size if 2 or more people follow it. People are saved as plain lists, with no name or id.
"""
import argparse
import datetime
import json
import math
import os
import re
import sys
from collections import Counter

import pubsubs as yt


def owner(kind, value):
    """Channel id behind a source, so it can be left out of the recommendations."""
    if kind == "video":
        items = yt.call("videos", part="snippet", id=value).get("items")
        return items[0]["snippet"]["channelId"] if items else None
    channel = yt.find_channel(kind, value)
    return channel["id"] if channel else None


def subscriptions(person, names, reserve):
    """Set of channel ids, or None if private or empty. reserve(pages) raises if the full list won't fit."""
    subs, token, first = set(), None, True
    while True:
        params = dict(part="snippet", channelId=person, maxResults=50)
        if token:
            params["pageToken"] = token
        try:
            page = yt.call("subscriptions", **params)
        except yt.ApiError as e:
            if e.reason in ("subscriptionForbidden", "accountClosed", "accountSuspended", "subscriberNotFound"):
                return None
            raise
        for item in page.get("items", []):
            channel = item["snippet"]["resourceId"]["channelId"]
            subs.add(channel)
            names[channel] = item["snippet"]["title"]
        if first:
            first = False
            total = page.get("pageInfo", {}).get("totalResults", 0)
            reserve(max(0, math.ceil(total / 50) - 1))
        token = page.get("nextPageToken")
        if not token:
            return subs or None


def main():
    sys.stdout.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description="Download commenters' public subscriptions.")
    ap.add_argument("sources", nargs="+", help="@handle, channel URL, channel id, or video URL")
    ap.add_argument("--people", type=int, default=500, help="most commenters to check (default 500)")
    ap.add_argument("--videos", type=int, default=5, choices=range(1, 51), metavar="1-50",
                    help="latest videos to read per creator (default 5)")
    ap.add_argument("--max-units", type=int, default=400, help="stop before this many quota units (default 400)")
    ap.add_argument("--out", help="file to write")
    args = ap.parse_args()
    if not os.environ.get("YOUTUBE_API_KEY", "").strip():
        sys.exit("Set YOUTUBE_API_KEY first. In PowerShell:  $env:YOUTUBE_API_KEY = 'your key'")
    sources = [yt.parse_source(s) for s in args.sources]
    out = args.out or "data-" + re.sub(r"[^\w-]", "", sources[0][1]) + ".json"
    if os.path.exists(out):
        sys.exit(f"{out} already exists. Rank it with:  python rank.py {out}\n"
                 "To download again, delete it or use --out.")
    yt.max_units = args.max_units

    owners, pools = [], []
    for name, (kind, value) in zip(args.sources, sources):
        channel = owner(kind, value)
        if not channel:
            print(f"{name}: not found")
            continue
        people = set()
        for video in yt.videos_of(kind, value, args.videos):
            try:
                people |= yt.commenters(video)
            except yt.ApiError as e:
                if e.reason not in ("commentsDisabled", "videoNotFound"):
                    raise
        print(f"{name}: {len(people)} commenters")
        owners.append(channel)
        pools.append(people - {channel})

    names, lists, checked = {}, [], 0
    fans = Counter()  # how many people follow each channel

    def reserve(more_pages):
        """Stops unless there's room for these pages, plus the sizes of every channel 2 or more people follow."""
        shared = sum(n >= 2 for n in fans.values())
        sizes = math.ceil((shared + 50 * (more_pages + 1)) / 50)
        if yt.units + more_pages + sizes > args.max_units:
            raise yt.ApiError(0, "limit", f"getting more wouldn't fit in {args.max_units} units")

    people = yt.pick(pools, args.people)
    for person in people:
        before = dict(names)
        try:
            reserve(2)  # this person's first page, and the sizes of the channels on it
            subs = subscriptions(person, names, reserve)
        except yt.ApiError as e:
            names = before  # drop the half-read list
            print(f"\nStopped early: {e}", end="")
            break
        checked += 1
        if subs:
            lists.append(sorted(subs))
            fans.update(subs)
        print(f"\rChecked {checked}/{len(people)}, public: {len(lists)}", end="", flush=True)
    print()
    if not lists:
        sys.exit("No public subscriptions collected, so nothing was saved.")

    # Channels only one person follows never get ranked, so don't spend units on their sizes.
    sizes, ids = {}, sorted(c for c in names if fans[c] >= 2)
    try:
        for i in range(0, len(ids), 50):
            page = yt.call("channels", part="statistics", id=",".join(ids[i:i + 50]), maxResults=50)
            for item in page.get("items", []):
                stats = item["statistics"]
                if not stats.get("hiddenSubscriberCount") and "subscriberCount" in stats:
                    sizes[item["id"]] = int(stats["subscriberCount"])
    except yt.ApiError as e:
        print(f"Some channel sizes are missing: {e}")

    lists.sort()  # so the order doesn't match the comments
    data = {"collected": datetime.date.today().isoformat(), "sources": args.sources,
            "source_channels": owners, "commenters_checked": checked, "people": lists,
            "channels": {c: {"name": names[c], "subscribers": sizes.get(c)} for c in sorted(names)}}
    with open(out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    print(f"Saved {out}: {len(lists)} people, {sum(map(len, lists))} subscriptions, {len(names)} different channels, {len(ids)} followed by 2 or more")
    print(f"Quota used: {yt.units} units")
    print(f"Next:  python rank.py {out}")


if __name__ == "__main__":
    try:
        main()
    except yt.ApiError as e:
        sys.exit(f"\nYouTube API error: {e}")
    except KeyboardInterrupt:
        sys.exit("\nStopped. Nothing was saved.")
