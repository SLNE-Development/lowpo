# Lowpo

Lowpo is a desktop 3D editor for polygon modeling, built with [Tauri](https://tauri.app), TypeScript and
[three.js](https://threejs.org). It ships with an embedded [MCP](https://modelcontextprotocol.io) server, so AI agents
such as Claude can drive the editor while you watch every change happen live.

## Features

- **Polygon modeling**: primitives, text and tubes; extrude, inset, bevel, loop cut, subdivide, merge, fill, booleans,
  mirror; vertex, edge and face selection with loops, rings and grow/shrink; non-destructive modifiers
- **Shapes and building blocks**: sweeps, lathes, lofts, extrusions (also from SVG), curves, walls with openings, roofs,
  stairs, wheels, rocks and trees, and your own generators as files
- **Model check and repair**: finds z-fighting, hidden, flipped, open and thin geometry in thousands of files, draws a
  picture per finding and repairs what it safely can
- **UV editing**: unwrap, pack, transform, texture scale in metres, decals, trim sheets
- **Materials**: PBR materials per object or per face, a shared library for all models of a project
- **Texture painting**: paint layers with blending, fill, merge and flatten; normal map from height; tileable patterns
- **Baking**: normal and ambient occlusion maps, atlases, palettes, wear and dirt, vertex colours
- **Animation**: keyframes, motion presets, path following, camera orbits and a timeline with playback; skeletons with
  inverse kinematics, retargeting, clothing checks and simple physics
- **Levels of detail and collision shapes** for games
- **Path-traced rendering** for presentation-quality images
- **Import and export**: glTF/GLB, OBJ, STL, PLY, FBX (with a Unity preset), USDZ (export), and native `.lowpo` projects
- **Command line** next to the open editor: check, fix, export, render, lod and run over whole folders
- **MCP server for AI agents**: 450+ tools covering every editor action, batch execution from JSON files, off-screen
  screenshots, and per-document targeting, so an agent can work in a background tab

## Install

Download the installer for your system from the
[latest release](https://github.com/slne-development/lowpo/releases/latest):

| System  | File                                                     |
| ------- | -------------------------------------------------------- |
| Windows | `Lowpo_<version>_x64_en-US.msi` or `Lowpo_<version>_x64-setup.exe` |
| macOS   | `Lowpo_<version>_universal.dmg` (Apple Silicon and Intel) |
| Linux   | `.AppImage`, `.deb` or `.rpm`                            |

The builds are not code-signed:

- **Windows**: SmartScreen may warn about an unknown publisher. Click *More info*, then *Run anyway*.
- **macOS**: Gatekeeper blocks the app on first launch. Right-click Lowpo in *Applications*, choose *Open*, and confirm,
  or run `xattr -dr com.apple.quarantine /Applications/Lowpo.app`.

## Connect an AI agent

While Lowpo is running, its MCP server listens on `http://127.0.0.1:4737/mcp`. Every request needs the bearer token
that Lowpo generates on first start. Click the MCP indicator in the status bar to copy a ready-made command, for example:

```bash
claude mcp add --transport http lowpo http://127.0.0.1:4737/mcp --header "Authorization: Bearer <token>"
```

## Command line

`lowpo-cli` lies next to the app (on Windows in `%LOCALAPPDATA%\Lowpo`; the installer does not change the `PATH`). It
runs any command of the editor without a window and next to an open editor, prints JSON and ends with 0 (done, nothing
found), 1 (findings or errors) or 2 (wrong usage):

```bash
lowpo-cli render models/ --output sheet.png --columns 6
lowpo-cli export models/ --format obj --output ../game/Assets/Models   # only what changed
lowpo-cli run models/ --script fix.js --backup --concurrency 4 --memory-limit 3000 --dry-run
lowpo-cli call files.search --files models/ --query chair --max-triangles 2000
lowpo-cli commands                                                      # all of them; describe <command> explains one
```

`lowpo-cli python <folder>` writes a Python package that builds, checks, reads and writes models without the editor and
calls the command line: see [python/README.md](python/README.md).

## Build from source

Requirements:

- [Node.js](https://nodejs.org) 24 and npm
- [Rust](https://rustup.rs) (stable, 1.94 or newer)
- The [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system (WebView2 on Windows, Xcode Command
  Line Tools on macOS, WebKitGTK on Linux)

```bash
git clone https://github.com/slne-development/lowpo.git
cd lowpo
npm ci
npm run app          # run the editor in development mode
npm run tauri build  # build installers into src-tauri/target/release/bundle
```

Checks that CI runs on every pull request:

```bash
npm run typecheck
npm test
cd src-tauri && cargo test
```

## Releasing

The version lives in `package.json` (`src-tauri/tauri.conf.json` reads it from there) and in `src-tauri/Cargo.toml`.
CI fails when the two differ.

To release:

1. Bump `version` in both `package.json` and `src-tauri/Cargo.toml` (and run `cargo check` to update `Cargo.lock`).
2. Merge the change into `master`.

The [Release workflow](.github/workflows/release.yml) sees that the tag `v<version>` does not exist yet, builds the
installers for Windows, macOS and Linux, and publishes them as a GitHub Release with generated release notes. Pushes
that do not change the version do not create a release.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
