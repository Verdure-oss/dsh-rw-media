# dsh-rw-media

Play **video and audio** files that live in a `dsh-remote` workspace directly in the
DSH right sidebar — no download, no local copy.

## Why this plugin exists

`dsh-remote` claims `dsh-resource://file/session/**` and
`dsh-resource://dsh-remote/**` with a native "file" tab that only renders text and
images; anything else becomes the placeholder
`二进制文件 (N bytes) — 请用「下载」…`.

`dsh-better-sidebar` has a media viewer, but it steps aside whenever another tab kind
claims the address, so its player never gets a chance.

This plugin registers a tab kind `rw-media` whose globs are **longer** than
`dsh-remote`'s. The tab registry ranks candidates by band, then by matched pattern
length, then registration order — so the longer glob wins and the media file lands
here instead of in the binary placeholder.

## How it works

| Half | File | Job |
| --- | --- | --- |
| host | `lib/index.js` | Registers `GET /rw-media?sessionId=…&path=…`, resolves SSH credentials for the session, reads the requested byte range over SFTP, answers `200`/`206`/`416` with `accept-ranges: bytes` so `<video>` can seek. |
| client | `lib/client.js` | Registers the `rw-media` sidebar-right tab kind (extensions: mp4/mov/m4v/webm/mkv/avi/mp3/wav/m4a/flac/ogg/opus/aac), renders `<video controls preload="metadata">` or `<audio controls>`. |

Credential resolution walks up from the session cwd to find `.dsh-remote-meta.json`,
takes its `alias`, and looks the machine up in `~/.dsh/remote-workspaces/machines.json`
for `host`/`port`/`username`/`privateKeyPath`.

## Install

Copied into `<profile>/node_modules/dsh-rw-media` and mounted from
`<profile>/cordis.patch.yml`:

```yaml
- insert:
    - id: rw-media
      name: 'dsh-rw-media'
```

Restart DSH (or reload the window) after changing the mount.

## Notes

- Codec support is whatever the Electron/Chromium build can decode — H.264/AAC in MP4
  works out of the box. HEVC/MKV may not play; that is a browser limitation, not a
  transport one.
- Seeking issues several range requests; each opens its own SSH channel. Fine for
  interactive use.
