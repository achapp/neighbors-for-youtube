# Neighbors for YouTube

A Chrome extension that adds a **"From your neighbors"** shelf to the YouTube home page.

Your *neighbors* are people who comment on the videos you watch. Some of them make their subscriptions public. The shelf recommends channels that several of your neighbors follow and you don't. It does this without YouTube's recommendation algorithm, an account, a server, or an API key.

Everything stays in your browser. Nothing is sent anywhere except the requests to YouTube itself.

> Status: an early prototype (v0.2) for personal experimenting. Expect rough edges.

## How it works

**Collecting, while you watch.** Each time you open a video:

1. The extension reads the newest commenters on that video (20 by default) through YouTube's web InnerTube API.
2. For each commenter it reads their public subscriptions through YouTube's **TV** InnerTube client (`TVHTML5`). The website no longer shows anyone's subscriptions, but the TV client still returns them, with no key and no login. It returns about 12 channels per request, so someone following 600 channels takes about 50 requests.
3. Commenters with private subscriptions are skipped, and nothing about them is stored. In practice about 30% are public.
4. A commenter whose list was read recently isn't read again; the extension just notes that you came across them again.

Requests go out one at a time, across all tabs, without your login cookies. At the first error from YouTube, collecting stops until you press **Resume** on the settings page, and the stop is recorded so you can see where the limit was.

**The shelf, on the home page.** It ranks channels by how many of your neighbors follow them, then makes a weighted random draw of 12. Each channel gets one card, with a video picked from its 3 newest full-length uploads (read from the channel's RSS feed). Channels you subscribe to or have watched are left out. Your own subscription list is read through InnerTube with your login, once a day (hourly after a failed read). The settings page shows how many channels it found and when, and can force a fresh read. Each card has a ⋮ menu with Watch later, Share, Not interested and Don't recommend channel. Watch later saves to your real YouTube Watch later list. Not interested and Don't recommend channel only affect the shelf and aren't sent to YouTube: Not interested hides that video and halves the channel's chance of being drawn, and Don't recommend channel keeps the channel off the shelf until you unblock it. Right after blocking, the card offers **Undo**. Later, use the Blocked channels list on the settings page. **Shuffle** draws again. The **?** next to the shelf's heading explains where its channels come from and whether your own subscriptions are public. The extension checks this on every visit to the home page by looking at your channel through the TV client without your login, the same way other people's copies would see it. After you change the setting, YouTube can take a while to report the new answer, so the shelf may lag behind. While your subscriptions are private, a line under the shelf's subtitle says so; its × hides it for good.

## Install

1. Download or clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.
4. Open YouTube and watch a few videos. The shelf appears on the home page once enough neighbors share a channel.

After changing any code: reload the extension in `chrome://extensions`, then refresh the YouTube tab.

## Settings

Open them from the extension's toolbar icon, or the shelf's Settings button.

**Collecting**
- **Collect while I watch.** Turns collecting on or off.
- **Commenters per video.** How many commenters to read on each video.
- **Comment order.** Newest or Top.
- **Collect from channels the shelf showed me.** Off by default: a channel you found through the shelf doesn't add neighbors, because clicking isn't liking. Subscribing to it turns collecting back on for that channel.
- **Re-read a known person's list after (days).**
- **Pause between requests (seconds).** 0 is fine in testing so far.
- **Storage cap (MB).** Past this, the oldest encounters are dropped. Chrome's limit is 10 MB.

**Shelf**
- **How each neighbor counts.** *1 for every channel they follow*, or *Pie split across their list*: each neighbor has one vote split evenly across everything they follow, so people who follow hundreds of channels count less per channel.
- **Divide by channel size.** Divides a channel's score by its subscriber count, or by the square root of it, so huge channels don't win just for being huge. This also lifts tiny channels, so try *Nothing* if the shelf feels random.
- **Fewest neighbors who must follow a channel.** Raising this from 2 to around 5 made the picks noticeably more relevant.

The settings page also shows how many neighbors are saved, storage used, and requests in the last hour and day. It lists the channels you've blocked on the shelf, newest first, with an Unblock button for each. You can delete recent history there and download a log with one entry per video collected: commenters, public and private, requests, response times and errors.

## What's stored

All in `chrome.storage.local`, on your computer only:

- For each neighbor with public subscriptions: their channel id, the channels they follow (with subscriber counts), when their list was read, and when you came across them.
- Channels you've watched, so they stay off the shelf.
- Your shelf feedback: Not interested, Don't recommend channel, and what was shown recently.
- Settings, request counts for the last 24 hours, and the per-video log.

Deleting a time window removes your encounters in that window. Anyone left with none is deleted.

## Known limitations

- Only one video is collected at a time. If you close or reload a tab, videos still waiting there are dropped, and a video cut off partway isn't logged.
- Only regular `/watch` pages are collected, not Shorts.
- Recommendations are broad until you have enough neighbors for real overlap.
- Only works where YouTube's TV client still returns subscriptions. That could change at any time.

## The Python scripts

These come from earlier experiments with the official YouTube Data API, before the extension collected its own data. Most of them need an API key in the `YOUTUBE_API_KEY` environment variable.

| Script | What it does |
|---|---|
| `pubsubs.py` | Measures what fraction of commenters have public subscriptions. Saves nothing. |
| `collect.py` | Downloads commenters' public subscriptions to `data-*.json` (not committed). |
| `rank.py` | Ranks channels in a data file, with the same counting options as the extension. No quota. |
| `build_recs.py` | Builds the old fixed recommendation list `extension/recs.js` (not committed, no longer used). |
| `describe.py` | Fetches channel descriptions and recent titles for a list of picks. |
| `tv_subscriptions.py` | The probe that found the TV client still returns subscriptions. No key needed. |
