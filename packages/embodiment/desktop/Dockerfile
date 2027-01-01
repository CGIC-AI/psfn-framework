# Everything that building and trying the desktop app on Linux needs, for a machine that has none of it installed.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl file libssl-dev libwebkit2gtk-4.1-dev librsvg2-dev libxdo-dev patchelf pkg-config xdg-utils \
    dbus-x11 fonts-dejavu-core gstreamer1.0-plugins-base gstreamer1.0-plugins-good imagemagick libegl1 libgl1-mesa-dri webkit2gtk-driver xauth xvfb
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.97.1 \
  && cargo install tauri-cli --version '^2' --locked && cargo install tauri-driver --version '^2' --locked \
  && chmod -R a+rwX /opt/cargo /opt/rustup
