# The app in a window of its own

A small [Tauri](https://v2.tauri.app) program around the built [app](../app). It contains the whole page, so it needs no
network and no browser. The page gets no access to the computer through it: there are no commands that it could call, it
cannot leave its own address, and what it exports goes to the folder for downloads without replacing anything there.
What it saves stays in the folder that the system gives to this program.

Linux is what has been built and started so far: in a container, on a virtual screen, drawn in software. Windows and macOS
have targets in `tauri.conf.json`, and nobody has built or tried them yet. Packages are not signed.

## Build

Build the page first, in `packages/embodiment`:

```sh
npm run app:build
```

With [Rust and the libraries for your system](https://v2.tauri.app/start/prerequisites/), then in this folder:

```sh
cargo install tauri-cli --version '^2' --locked
cargo test
cargo tauri build --bundles deb   # nsis on Windows, dmg on macOS
```

On a Linux machine without these libraries a container has them. From `packages/embodiment`:

```sh
docker build -t embodiment-desktop - < desktop/Dockerfile
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/tmp/cargo \
  -v "$PWD:/work" -w /work/desktop embodiment-desktop cargo tauri build --bundles deb
```

The package is then in `desktop/target/release/bundle/deb`.
