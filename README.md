# Insta360 GO Ultra WiFi Transfer: copy videos to Mac or PC without the app

Download videos and photos from your **Insta360 GO Ultra** to your **Mac, Windows PC or Linux laptop over WiFi**. No USB cable, no Insta360 app, no phone. Free and open source.

- Browse the camera like YouTube: thumbnails, durations, and **hover a video to play a preview**
- Copy many files at once, straight into a folder on your laptop
- Interrupted copies resume where they stopped; files you already have are skipped
- Zero dependencies: just Node.js

**Website:** https://huynhngthach.github.io/insta360-go-transfer/

![Screenshot: file list and transfer queue](docs/screenshot.jpg)

> Unofficial tool. Not affiliated with or endorsed by Insta360. Use at your own risk.

## How it works

```
 browser (localhost:3360)  ──>  server.js (on your laptop)  ──WiFi──>  camera (192.168.42.1)
                                     │
                                     └──> ~/Downloads/Insta360/
```

The browser can't talk to the camera directly: the camera sends no CORS headers. So `server.js` sits in the middle. It talks to the camera and writes files straight to disk.

## Requirements

- Node.js 18 or newer (`node -v`). No `npm install` needed: zero dependencies.

## Use it

1. **Turn on WiFi on the camera.** On the GO Ultra, open the WiFi / connection menu (the same one the Insta360 app uses for pairing).
2. **Join the camera's WiFi on your laptop.** The network name looks like `GO Ultra XXXXXX`. The password is in the camera's WiFi settings (older Insta360 models use `88888888`).
3. **Close the Insta360 phone app**, or turn off its WiFi. The camera usually accepts only one WiFi client at a time.
4. Start the server:

   ```bash
   cd insta360-go-transfer && npm start
   ```

5. Open http://localhost:3360, click **Refresh list**, tick files, click **Copy to laptop**.

While your laptop is on the camera's WiFi it has no internet. That's normal.

### Features

- **Grid view** with thumbnails and durations. Hover a video card and it plays muted in place, with a progress bar. Double-click or ⤢ opens the full preview.
- Thumbnails and hover previews use the camera's low-res **LRV** proxy when one exists, so they cost little WiFi. Thumbnails are cached in the browser (IndexedDB), so the second visit shows them instantly. LRV files are hidden next to their video; the LRV filter shows them.
- **List view** (toggle) with small thumbnails, type, size, date and an "On laptop" column (Copied / Partial / Size differs).
- Filters: videos, photos, LRV proxy files, "Not copied" (only what you haven't copied yet). Sort by newest, oldest, largest or name.
- The selection bar sticks to the top while you scroll, so **Copy to laptop** is always in reach.
- Transfer queue with progress, speed and ETA. One file at a time, which is what the camera handles best.
- **Resume**: an interrupted file is kept as `name.part`. Click **Resume / retry** and it continues where it stopped (if the camera supports HTTP Range requests; otherwise it starts the file over).
- Files already on the laptop with the same size are skipped.
- Change the save folder in the header. **Open folder** opens it in Finder.

### Settings

Environment variables, all optional:

| Variable       | Default                  | What                         |
|----------------|--------------------------|------------------------------|
| `CAMERA_HOST`  | `192.168.42.1`           | Camera IP (add `:port` if needed) |
| `DOWNLOAD_DIR` | `~/Downloads/Insta360`   | Where files are saved        |
| `PORT`         | `3360`                   | Port of the web UI           |

Camera IP and save folder can also be changed in the UI.

## How it talks to the camera

0. **Camera control protocol, TCP port 6666** (what the Insta360 phone app uses; tried first). The GO Ultra has no OSC API: every OSC URL answers `400` with body `1000`, and `/DCIM/` folders answer `403`. So the file list comes from the `GetFileList` command over TCP, and each file is then downloaded over plain HTTP from `/DCIM/Camera01/<name>`. The TCP session stays open while downloading. Implementation: [insta-tcp.js](insta-tcp.js), based on the reverse engineering in [RigacciOrg/insta360-wifi-api](https://github.com/RigacciOrg/insta360-wifi-api).
1. **OSC API** (Open Spherical Camera, what Insta360 documents for its 360 cameras): `GET /osc/info`, then `POST /osc/commands/execute` with `camera.listFiles`. Files are downloaded from the `fileUrl` each entry returns (usually `/DCIM/Camera01/...`).
2. **Fallback:** if OSC is missing or returns nothing, it reads `/DCIM/` as an HTML directory listing and uses `HEAD` requests to get file sizes.

The header shows which method worked ("listed via OSC API" or "listed via HTTP directory index").

## If it doesn't connect

**Diagnostics button:** while connected to the camera's WiFi, click **Diagnostics**. It sends a set of test requests to the camera and saves every raw response to `diagnostics/diag-<time>.txt` in this folder. Your laptop has no internet while it's on the camera's WiFi, so switch back to your normal WiFi afterwards and attach that file to a GitHub issue (check it first: it lists your camera's file names).

The server also tries several `camera.listFiles` parameter sets on its own (cameras reject unknown parameters with HTTP 400) and remembers the first one that works.

- Red dot / "No camera at 192.168.42.1": check that the laptop really is on the camera's WiFi (`ifconfig` should show a `192.168.42.x` address). If the camera uses another IP, look at your router address in the WiFi details: that's the camera. Put it in the **Camera** field.
- Connected, but no files listed: the header shows the error from each method. Run **Diagnostics** and open an issue with the result. The protocol was reverse engineered and tested on the GO Ultra; other models or firmware versions may answer differently.
- Transfers stall: keep the camera close to the laptop and the camera awake. Click **Resume / retry** to continue.

## Test without the camera

A fake camera is included. It serves 7 fake files (~360 MB of generated bytes) at 12 MB/s:

```bash
npm run mock
```

```bash
npm run dev:mock
```

Then open http://localhost:3360. Files go to `./test-downloads`.

The generated files are random bytes, so they have no thumbnails. To test thumbnails and hover previews, point the mock at a folder of real files named like the camera's (`VID_…mp4`, `LRV_…lrv`, `IMG_…jpg`):

```bash
MOCK_MEDIA_DIR=/path/to/clips npm run mock
```

## Safety

The server listens on `127.0.0.1` only and refuses requests from other websites (Origin and Host checks), so nothing outside your laptop can use it. It only reads from the camera; it never deletes or changes files on it.
