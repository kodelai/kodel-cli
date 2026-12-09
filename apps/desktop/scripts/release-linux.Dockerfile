# The Linux part of a release built on a person's machine (scripts/release-local.ts): the tools the `desktop` job of
# release.yml installs on ubuntu-22.04, the oldest Ubuntu we build on, so the deb and the AppImage need no newer glibc
# than 2.35. Built for linux/amd64; on an Apple silicon Mac Docker runs it emulated. The Rust toolchain is installed
# from rust-toolchain.toml at run time and kept in a volume.
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
  && apt-get install -y -qq curl ca-certificates git unzip xz-utils build-essential rsync file \
     libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils xvfb libdbus-1-dev >/dev/null \
  && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null \
  && apt-get install -y -qq nodejs >/dev/null \
  && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://bun.sh/install | bash >/dev/null \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none >/dev/null
ENV PATH=/root/.bun/bin:/root/.cargo/bin:$PATH
