# The app in a window of its own

A small [Tauri](https://v2.tauri.app) program around the built [app](../app). It contains the whole page, so it needs no
network and no browser. The page gets no access to the computer through it: there are no commands that it could call, and it
cannot leave its own address. What it exports goes to the folder for downloads, without replacing anything there. What it
saves stays in the folder that the system gives to this program. Whoever starts it twice gets the window that is there, and
a window that is closed saves first.

| System | Packages | What has been tried |
| --- | --- | --- |
| Linux | `.deb`, `.rpm`, `.AppImage` | Installed and used in containers without a network, on X11 and on Wayland, in software and with a graphics card. Nobody has sat before it yet |
| Windows | installer | Made on Linux. Never started |
| macOS | `.dmg` | The compiler takes it. Never packed and never started |

Packages are not signed.

## Build

In `packages/embodiment`, on a Linux machine with docker and nothing else for this:

```sh
npm run desktop:build               # the packages for Linux
npm run desktop:build -- --others   # also an installer for Windows, and whether the compiler takes it for macOS
```

The first time makes an image with Rust and the libraries, which takes some minutes. On Windows and macOS, and on Linux with
`-- --native`, the same command uses [Rust and the libraries of the computer](https://v2.tauri.app/start/prerequisites/)
and `cargo install tauri-cli --version '^2' --locked`. The tests of the program are part of every build. Packages, their
digests and the log lie in `artifacts/desktop-build/<run>/` of the repository.

A package for Linux needs a system at least as new as the one it was built on, which is Ubuntu 24.04. It uses WebKitGTK 4.1
of the system. Only the AppImage, which is much larger, brings its own.

## Try

```sh
npm run desktop:test                # what a person does, on X11 and Wayland
CARD="--device /dev/dri/renderDN" npm run desktop:test -- --graphics  # also with this graphics card
npm run desktop:test -- --fedora    # also installs the .rpm on Fedora
```

This installs the packages from the last build. Then it tries the sample, chooses a file in the window of the system, edits,
exports, takes the graphics card away, closes and comes back. Pictures, versions of WebKitGTK and of the driver, and what
really drew, lie in `artifacts/desktop/<run>/`. WebKit tells no page which graphics card it uses, so the test looks at the
libraries and threads of its process.

On a Windows or macOS computer these are the steps to go through by hand, without a network: install and start it, try the
sample, import a figure from a file, change clothes and close the window within two seconds, start it again and find the
change, export the world twice and find two files, start it a second time and get the same window.
