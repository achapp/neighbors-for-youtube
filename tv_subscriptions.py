"""Read a channel's public subscriptions through YouTube's TV InnerTube client (no API key).

Usage:
    python tv_subscriptions.py https://www.youtube.com/@SomeHandle
"""
import json, re, sys, time, urllib.request
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9"}
TV_UA = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"
VERSION = "7.20251120.10.00"

html = urllib.request.urlopen(urllib.request.Request(sys.argv[1], headers=UA), timeout=30).read().decode("utf-8", "replace")
cid = re.search(r'"externalId":"(UC[\w-]{22})"', html) or re.search(r'<meta itemprop="identifier" content="(UC[\w-]{22})"', html)
cid = cid.group(1)
print("Channel id:", cid)

def tv(body):
    body = {"context": {"client": {"clientName": "TVHTML5", "clientVersion": VERSION, "hl": "en", "gl": "US"}}, **body}
    req = urllib.request.Request("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", data=json.dumps(body).encode(),
        headers={"User-Agent": TV_UA, "Content-Type": "application/json", "X-Youtube-Client-Name": "7", "X-Youtube-Client-Version": VERSION})
    return urllib.request.urlopen(req, timeout=30).read().decode("utf-8", "replace")

def find(n, key):
    if isinstance(n, dict):
        for k, v in n.items():
            if k == key: yield v
            yield from find(v, key)
    elif isinstance(n, list):
        for v in n: yield from find(v, key)

data = json.loads(tv({"browseId": cid}))
shelf = next((s for s in find(data, "shelfRenderer") if "Subscriptions" in json.dumps(s.get("headerRenderer", {}))), None)
if not shelf:
    sys.exit("No Subscriptions row returned.")
text = json.dumps(shelf["content"], separators=(",", ":"))
names = re.findall(r'"tileMetadataRenderer":\{"title":\{"simpleText":"([^"]+)"', text)
tokens = lambda t: re.findall(r'"(?:nextContinuationData|continuationCommand)":\{"(?:continuation|token)":"([^"]+)"', t)
toks, pages = tokens(text), 1
while toks and pages < 50:
    more = tv({"continuation": toks[0]})
    new = re.findall(r'"tileMetadataRenderer":\{"title":\{"simpleText":"([^"]+)"', more)
    if not new or set(new) <= set(names): break
    names += [n for n in new if n not in names]; pages += 1; toks = tokens(more); time.sleep(0.4)
print(f"{len(names)} subscriptions in {pages} page(s), in the order returned:")
for i, n in enumerate(names, 1):
    print(f"{i:3}. {n}")
