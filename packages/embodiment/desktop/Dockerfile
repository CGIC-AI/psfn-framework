# Everything that building and trying the desktop app on Linux needs, for a machine that has none of it installed.
FROM ubuntu:24.04 AS linux
ENV DEBIAN_FRONTEND=noninteractive RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# First what builds, then what tries: two kinds of screen, a pointer, pictures of the screen, and what drives the window.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl file libssl-dev libwebkit2gtk-4.1-dev librsvg2-dev libxdo-dev patchelf pkg-config xdg-utils \
  && apt-get install -y --no-install-recommends \
    dbus-x11 fonts-dejavu-core gstreamer1.0-plugins-base gstreamer1.0-plugins-good imagemagick libegl1 libgl1-mesa-dri mesa-utils nodejs \
    openbox webkit2gtk-driver weston xdotool xvfb \
  && rm -rf /var/lib/apt/lists/*
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.97.1 \
  && cargo install tauri-cli --version '^2' --locked && cargo install tauri-driver --version '^2' --locked \
  && chmod -R a+rwX /opt/cargo /opt/rustup
# A Wayland screen in a window, which takes a pointer.
RUN apt-get update && apt-get install -y --no-install-recommends labwc wlr-randr

# What makes an installer for Windows here, and lets the compiler read the program as it is on macOS.
FROM linux AS others
RUN apt-get update && apt-get install -y --no-install-recommends g++-mingw-w64-x86-64 gcc-mingw-w64-x86-64 nsis \
  && rustup target add x86_64-pc-windows-gnu aarch64-apple-darwin && chmod -R a+rwX /opt/rustup
