# Reward Desk OBS

Windows x64 plugin for OBS Studio 32+. Version 0.15.1 shares one data profile and one active backend with the standalone app.

![Native OBS dock](screenshots/obs-dock.png)

![Local browser editor](screenshots/obs-browser-editor.png)

## Hearing Rewards In Your Headphones

Enable **Control audio via OBS** in the Browser source properties. Then open Audio Mixer → Advanced Audio Properties and set the Reward Desk OBS source's Audio Monitoring to **Monitor and Output**. In Settings → Audio → Advanced → Monitoring Device, select your headphones (or the headset for VR).

Without monitoring, the source can play to viewers while remaining silent in your headphones; this is not a playback failure. **Monitor Only (mute output)** disables direct output to the stream/recording, so it is not the setting for both you and viewers. Check the source's mixer level, volume and selected output tracks using Test in the editor. If you hear doubled audio, check whether Desktop Audio is capturing the monitored sound again. This applies to sound rewards and video audio alike.

## Shared Data

| | App | OBS plugin |
| --- | --- | --- |
| Data profile | `%LOCALAPPDATA%/FermionaPlay/RewardDesk` | same shared folder |
| Window cache | `%APPDATA%/RewardDesk` | `%APPDATA%/RewardDeskOBS` |
| Runtime | RewardDesk.exe | bundled RewardDeskOBS.exe |
| AppUserModelID | com.fermionaplay.rewarddesk | com.fermionaplay.rewarddeskobs |
| Source port | selected legacy profile's port, otherwise 18874 | same port and token |
| Repository | foolka/reward-desk | foolka/reward-desk-obs |
| Release tag | vX.Y.Z | vX.Y.Z |

The runtime product identity is fixed in this repository. Both projects build independently. The native dock resolves Windows Local AppData explicitly, matching the common Electron data path. Legacy databases are inspected without opening Store (which recovers interrupted jobs). If only one legacy profile contains data, it is selected automatically; two populated profiles require an explicit choice. A SQLite backup includes WAL, media and private files are verified, and the completed directory is published atomically. Originals remain untouched. Missing, renamed, redirected or corrupt databases fail closed. The shared manifest forbids silently returning to an old database. Credentials retain Windows DPAPI protection.

A transactional PID/identity lease is acquired before Store, Twitch and playback start. A live owner is never replaced by a timeout. The second app opens the existing editor in its own native window; the OBS dock uses the common descriptor. Only the backend owner can process redemptions and refunds. Desktop and browser editing retain the existing exclusive editor lease. Both installed products must be updated; old binaries do not understand the common profile.

The native Qt dock connects to the common backend or launches its bundled runtime without a visible Electron window. Loopback HTTP uses a per-process random capability from the shared profile. Source capability is separate and remains stable across restarts. Dock permissions cover status, pause, stop, reconnect, opening/attaching the editor and checking the active backend's updates. The browser editor receives a separate fragment capability and a single-writer lease. Arbitrary file paths, native lifecycle commands and recovery paths are not accepted by the HTTP API. The desktop proxy's preload allows only window controls and taskbar pinning, restricted to its top-level local editor. Uploads retain the 512 MiB streaming limit.

When the originating OBS exits, the runtime stays alive while a connected editor is active, then exits gracefully. Interrupted jobs require attention on next start; they are never replayed silently. Closing the editor alone does not stop playback while OBS is running. Source heartbeat/reconnect and optional source-only OBS recovery remain in place.

Profile recovery uses a native Windows folder picker and confirmation; HTTP requests cannot supply a recovery path. The data-folder button opens the common profile. Recovery adds missing unpublished local rewards; initial shared migration instead copies the entire selected profile, including credentials and history. Public update channels remain separate. Close both products for backup/update; install the plugin with its own installer. The standalone automatic installer refuses to proceed while OBS or another editor is active.

## Build

Requires Node 24.14+, Visual Studio C++ Build Tools, CMake, the official OBS Qt 6.8 x64 SDK and Inno Setup. No Qt/OBS DLLs are copied into OBS itself.

```powershell
npm ci
$env:QT_SDK = 'C:\path\to\obs-qt6-sdk'
$env:ISCC_EXE = 'C:\path\to\ISCC.exe'
npm run build
npm run installer
```

Run `npm test` and `npm run test:obs`. UI tests use isolated profiles without Twitch. With QT_SDK set they also render the real native dock and check its common data path. Cross-product checks additionally cover both startup orders, one backend, shared drafts and Steam requests, stable source identity and the desktop proxy window. Close both products before updating.

## Upgrade From The Combined Repository

Install 0.10.0 over the existing OBS plugin, without uninstalling or deleting its profile. Installer identity, runtime name, profile, Twitch Client ID and source port are unchanged. The old `foolka/reward-desk` repository provides one `obs-v0.10.0` transition release with the same plugin installer, so older versions can discover it. Version 0.10.0 and later check only `foolka/reward-desk-obs` and stable `v*` tags. The desktop installer is never accepted. An old copy of the desktop app is not a dependency.
