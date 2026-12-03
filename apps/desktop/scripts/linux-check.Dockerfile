# The tools the `desktop` CI job installs on Ubuntu, baked once so `scripts/linux-check.sh` does not fetch them on
# every run. The Rust toolchain itself is installed by rustup from rust-toolchain.toml at run time (and kept in a
# volume), so this image does not change when the toolchain does.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
  && apt-get install -y -qq curl ca-certificates git unzip xz-utils build-essential rsync file \
     libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils xvfb >/dev/null \
  && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null \
  && apt-get install -y -qq nodejs >/dev/null \
  && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://bun.sh/install | bash >/dev/null \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none >/dev/null
ENV PATH=/root/.bun/bin:/root/.cargo/bin:$PATH
RUN git config --global user.email ci@example.com && git config --global user.name CI
