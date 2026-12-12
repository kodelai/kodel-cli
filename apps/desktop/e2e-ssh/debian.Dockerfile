# A test server for the desktop's SSH installer (scripts/ssh-e2e.sh): Debian 12, as ubuntu.Dockerfile.
FROM debian:12
ENV container=docker DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus dbus-user-session libpam-systemd openssh-server \
      ca-certificates curl git nodejs npm && rm -rf /var/lib/apt/lists/*
COPY sshd.conf /etc/ssh/sshd_config.d/50-test.conf
RUN useradd -m -s /bin/bash deploy && passwd -d deploy && systemctl enable ssh
COPY kodel.tgz /tmp/kodel.tgz
RUN su deploy -c 'npm install -g --silent --no-fund --no-audit --prefix "$HOME/.kodel-npm" /tmp/kodel.tgz'
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
