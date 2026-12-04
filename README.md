# AniFam — Windows & Linux (Tauri v2 / Rust)

AniFam for PC — the Windows and Linux version of the AniFam Android app
for watching anime. Same Liquid Glass design, player, downloads, Sub/Dub,
community and watchparty — rebuilt with Rust + Tauri, so the Windows
installer is only about 4 MB.

**[Download the latest release](https://github.com/VertexShihab/AniFam-Desktop/releases/latest)**
— Windows setup (.exe) / MSI, Linux .deb / AppImage.

## Screenshots

| Home (dark) | Home (light) |
| --- | --- |
| ![Home — dark theme](docs/screenshots/home-dark.jpg) | ![Home — light theme](docs/screenshots/home-light.jpg) |

| Details (dark) | Player |
| --- | --- |
| ![Anime details — dark theme](docs/screenshots/details-dark.jpg) | ![Player with playback settings](docs/screenshots/player.jpg) |

| Settings (light) | Community (light) |
| --- | --- |
| ![Settings — light theme](docs/screenshots/settings-light.png) | ![Community — light theme](docs/screenshots/community-light.png) |

## Credits

- **AniFam** — the original Android app, its servers and API, which this
  PC version is built on.
- **HiAnime** — streaming source shown in the player.

## Build

```sh
cargo tauri build
```

Windows installers are built by GitHub Actions (`.github/workflows/build.yml`)
on `v*` tags; Linux .deb / AppImage are built locally.

Before any release, run `bash scripts/verify-version.sh [vX.Y.Z]` — it fails
unless `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and `Cargo.lock`
all carry the same version (and the tag, when given). The app's displayed
version comes from `CARGO_PKG_VERSION`, so a stale `Cargo.toml` ships a
binary that reports the old version and asks to update forever (v2.3.8).
