"""What fraction of YouTube commenters have public subscriptions?

Usage:
    python pubsubs.py "@SomeCreator" "https://www.youtube.com/watch?v=..." [--limit 500]

Keep the quotes: PowerShell treats a bare @ as its own syntax.

Give it creators (@handle, channel URL, or UC... id) and/or videos. It collects
commenters, checks whether each one's subscription list is public, and prints
counts. It saves nothing, and never prints who anyone is.

Needs an API key with "YouTube Data API v3" enabled, in YOUTUBE_API_KEY.
Each request costs 1 of the 10,000 free daily units.
"""
import argparse
import json
import math
import os
import random
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter

API = "https://www.googleapis.com/youtube/v3/"
units = 0  # requests made, at 1 quota unit each
max_units = None  # collect.py sets this, and call() refuses to go past it


class ApiError(Exception):
    def __init__(self, status, reason, message):
        super().__init__(f"{status} {reason}: {message}")
        self.status, self.reason = status, reason


def call(endpoint, **params):
    """One GET request. Retries rate limits and server errors, raises ApiError otherwise."""
    global units
    url = API + endpoint + "?" + urllib.parse.urlencode(params)
    # The key goes in a header so it can't end up in a printed URL.
    req = urllib.request.Request(url, headers={"X-goog-api-key": os.environ["YOUTUBE_API_KEY"].strip()})
    for attempt in range(4):
        if max_units is not None and units >= max_units:
            raise ApiError(0, "limit", f"reached the limit of {max_units} units")
        units += 1
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                err = json.loads(e.read())["error"]
                reason = (err.get("errors") or [{}])[0].get("reason", "unknown")
                message = re.sub(r"<[^>]+>", "", err.get("message", ""))
            except (ValueError, KeyError, TypeError):
                reason, message = "unknown", str(e)
            retry = e.code >= 500 or reason in ("rateLimitExceeded", "userRateLimitExceeded")
            failure = ApiError(e.code, reason, message)
        except (urllib.error.URLError, TimeoutError) as e:
            retry, failure = True, ApiError(0, "network", str(e))
        if not retry or attempt == 3:
            raise failure
        time.sleep(2 ** attempt)


def parse_source(s):
    """Returns ('video', id), ('id', channel id) or ('handle', @handle)."""
    if m := re.search(r"(?:[?&]v=|youtu\.be/|/shorts/|/live/|/embed/)([\w-]{11})", s):
        return "video", m[1]
    if m := re.search(r"(?:^|/channel/)(UC[\w-]{22})", s):
        return "id", m[1]
    if m := re.search(r"(?:^|/)(@[^/?#\s]+)", s):
        return "handle", urllib.parse.unquote(m[1])
    sys.exit(f"Can't tell what this is: {s}\nUse an @handle, a channel URL, or a video URL.")


def find_channel(kind, value):
    """Channel resource for an id or handle, or None."""
    key = "id" if kind == "id" else "forHandle"
    items = call("channels", part="id,contentDetails", **{key: value}).get("items")
    return items[0] if items else None


def videos_of(kind, value, count):
    """Video ids to read comments from: the video itself, or a channel's latest uploads."""
    if kind == "video":
        return [value]
    channel = find_channel(kind, value)
    if not channel:
        return []
    uploads = channel["contentDetails"]["relatedPlaylists"]["uploads"]
    page = call("playlistItems", part="contentDetails", playlistId=uploads, maxResults=count)
    return [i["contentDetails"]["videoId"] for i in page.get("items", [])]


def commenters(video):
    """Channel ids of people with a top-level comment, skipping the video's own creator."""
    page = call("commentThreads", part="snippet", videoId=video, maxResults=100, textFormat="plainText")
    found = set()
    for item in page.get("items", []):
        thread = item["snippet"]
        author = thread["topLevelComment"]["snippet"].get("authorChannelId", {}).get("value")
        if author and author != thread.get("channelId"):
            found.add(author)
    return found


def check(person):
    """('public', number of subs) or (why not, None). Raises if the answer says nothing about the person."""
    try:
        page = call("subscriptions", part="id", channelId=person, maxResults=1)
    except ApiError as e:
        if e.reason == "subscriptionForbidden":
            return "private", None
        if e.reason in ("accountClosed", "accountSuspended", "subscriberNotFound"):
            return "gone", None
        raise
    total = page.get("pageInfo", {}).get("totalResults", 0)
    return ("public", total) if total else ("empty", None)


def wilson(k, n, z=1.96):
    """95% confidence interval for k out of n."""
    p, d = k / n, 1 + z * z / n
    mid = (p + z * z / (2 * n)) / d
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return max(0, mid - half), min(1, mid + half)


def pick(pools, limit):
    """Takes people evenly from each source, so one busy creator doesn't swamp the sample."""
    pools = [random.sample(sorted(p), len(p)) for p in pools]
    chosen = {}
    while any(pools) and len(chosen) < limit:
        for p in pools:
            if p and len(chosen) < limit:
                chosen[p.pop()] = True
    return list(chosen)


def main():
    sys.stdout.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description="What fraction of YouTube commenters have public subscriptions?")
    ap.add_argument("sources", nargs="+", help="@handle, channel URL, channel id, or video URL")
    ap.add_argument("--limit", type=int, default=500, help="most people to check (default 500)")
    ap.add_argument("--videos", type=int, default=5, choices=range(1, 51), metavar="1-50",
                    help="latest videos to read per creator (default 5)")
    ap.add_argument("--control", metavar="CHANNEL", help="a channel you know has public subs, to prove the check works")
    args = ap.parse_args()
    if not os.environ.get("YOUTUBE_API_KEY", "").strip():
        sys.exit("Set YOUTUBE_API_KEY first. In PowerShell:  $env:YOUTUBE_API_KEY = 'your key'")
    sources = [(s, *parse_source(s)) for s in args.sources]

    if args.control:
        kind, value = parse_source(args.control)
        channel = None if kind == "video" else find_channel(kind, value)
        if not channel:
            sys.exit("Control channel not found.")
        result, total = check(channel["id"])
        print(f"Control: {result}" + (f", {total} subscriptions" if total else ""))
        if result != "public":
            sys.exit("The control isn't readable, so a low fraction wouldn't mean anything. Stopping.")

    pools = []
    for name, kind, value in sources:
        people = set()
        try:
            videos = videos_of(kind, value, args.videos)
        except ApiError as e:
            if e.reason not in ("playlistNotFound", "channelNotFound"):
                raise
            videos = []
        for v in videos:
            try:
                people |= commenters(v)
            except ApiError as e:
                if e.reason not in ("commentsDisabled", "videoNotFound"):
                    raise
        print(f"{name}: {len(videos)} videos, {len(people)} commenters")
        pools.append(people)

    people = pick(pools, args.limit)
    if not people:
        sys.exit("No commenters found.")

    counts, sizes, stopped = Counter(), [], None
    for i, person in enumerate(people, 1):
        try:
            result, total = check(person)
        except ApiError as e:
            stopped = e
            break
        counts[result] += 1
        if total:
            sizes.append(total)
        print(f"\rChecked {i}/{len(people)}, public so far: {counts['public']}", end="", flush=True)
    print()

    n = sum(counts.values())
    if stopped:
        print(f"\nStopped early: {stopped}")
    if not n:
        sys.exit(1)
    low, high = wilson(counts["public"], n)
    print(f"\nPublic subscriptions: {counts['public']} of {n} = {counts['public'] / n:.1%}"
          f"  (95% interval {low:.1%} to {high:.1%})")
    print(f"Private: {counts['private']}   Public but empty: {counts['empty']}   Account gone: {counts['gone']}")
    if sizes:
        print(f"Subscriptions per public person: median {statistics.median(sizes):g}, "
              f"and {sum(s >= 20 for s in sizes)} have at least 20")
    print(f"Per 1,000 commenters, expect about {1000 * low:.0f} to {1000 * high:.0f} people with public subs.")
    if not counts["public"] and not args.control:
        print("Zero could also mean this key can't read anyone's subs. Rerun with --control to rule that out.")
    print(f"Quota used: about {units} units")


if __name__ == "__main__":
    try:
        main()
    except ApiError as e:
        sys.exit(f"\nYouTube API error: {e}")
    except KeyboardInterrupt:
        sys.exit("\nStopped.")
