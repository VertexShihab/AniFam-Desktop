# AniFam — Windows (Tauri v2 / Rust)

AniFam for PC — the Windows version of the AniFam Android app for watching
anime. Same Liquid Glass design, player, downloads, Sub/Dub, community and
watchparty — rebuilt with Rust + Tauri, so the Windows installer stays small.

**[Download the latest release](https://github.com/VertexShihab/AniFam-Desktop/releases/latest)**
— Windows setup (.exe) or MSI.

## Screenshots

| Home (dark) | Home (light) |
| --- | --- |
| ![Home — dark theme](docs/screenshots/home-dark.jpg) | ![Home — light theme](docs/screenshots/home-light.jpg) |

| Details (dark) | Details (light) |
| --- | --- |
| ![Anime details — dark theme](docs/screenshots/details-dark.jpg) | ![Anime details — light theme](docs/screenshots/details-light.jpg) |

| Watch page | Player settings |
| --- | --- |
| ![Watch page with episodes and recommendations](docs/screenshots/watch-dark.jpg) | ![Fullscreen player with playback and subtitle settings](docs/screenshots/player-settings.jpg) |

| History & watch stats (dark) | History & watch stats (light) |
| --- | --- |
| ![History and watch stats — dark theme](docs/screenshots/history-dark.jpg) | ![History and watch stats — light theme](docs/screenshots/history-light.jpg) |

## Credits

- **AniFam** — the original Android app, its servers and API, which this
  PC version is built on.
- **HiAnime** — streaming source shown in the player.

## Build

```sh
cargo tauri build
```

Windows installers are built by GitHub Actions (`.github/workflows/build.yml`)
on `v*` tags and published directly to the GitHub Release.

Before any release, run `bash scripts/verify-version.sh [vX.Y.Z]` — it fails
unless `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and `Cargo.lock`
all carry the same version (and the tag, when given). The app's displayed
version comes from `CARGO_PKG_VERSION`, so a stale `Cargo.toml` ships a
binary that reports the old version and asks to update forever (v2.3.8).
