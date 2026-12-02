"""Fetch each channel's own description and latest video titles, so we can tell what it's about.

Usage:
    python describe.py picks.txt

picks.txt has one channel per line: channel id, a tab, then its name.
Writes descriptions.txt. Costs 1 unit per 50 channels, plus 1 per channel for the titles.
"""
import sys

import pubsubs as yt


def main():
    sys.stdout.reconfigure(errors="replace")
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    ids = [line.split("\t")[0].strip() for line in open(sys.argv[1], encoding="utf-8") if line.strip()]
    yt.max_units = len(ids) + len(ids) // 50 + 5

    channels = {}
    for i in range(0, len(ids), 50):
        page = yt.call("channels", part="snippet,contentDetails", id=",".join(ids[i:i + 50]), maxResults=50)
        for item in page.get("items", []):
            channels[item["id"]] = item

    with open("descriptions.txt", "w", encoding="utf-8") as out:
        for n, c in enumerate(ids, 1):
            item = channels.get(c)
            if not item:
                continue
            uploads = item["contentDetails"]["relatedPlaylists"]["uploads"]
            try:
                videos = yt.call("playlistItems", part="snippet", playlistId=uploads, maxResults=5).get("items", [])
            except yt.ApiError:
                videos = []
            out.write(f"## {item['snippet']['title']}\n{item['snippet'].get('description', '').strip()}\n")
            for v in videos:
                out.write(f"- {v['snippet']['publishedAt'][:10]}  {v['snippet']['title']}\n")
            out.write("\n")
            print(f"\r{n}/{len(ids)}", end="", flush=True)
    print(f"\nWrote descriptions.txt. Quota used: {yt.units} units")


if __name__ == "__main__":
    try:
        main()
    except yt.ApiError as e:
        sys.exit(f"\nYouTube API error: {e}")
