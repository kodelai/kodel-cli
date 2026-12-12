# A test server for the desktop's SSH installer (scripts/ssh-e2e.sh): Ubuntu 24.04 with systemd as PID 1, sshd, and
# the user `deploy` (no password). Its Node is too old (18), so the installer downloads its own; kodel is installed
# beforehand from the checkout's packed CLI, as the version the test asks for. sudo lets `deploy` in without a
# password, so the installer turns linger on with `sudo -n`.
FROM ubuntu:24.04
ENV container=docker DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus dbus-user-session libpam-systemd openssh-server \
      ca-certificates curl git nodejs npm sudo && rm -rf /var/lib/apt/lists/*
COPY sshd.conf /etc/ssh/sshd_config.d/50-test.conf
RUN useradd -m -s /bin/bash deploy && passwd -d deploy && systemctl enable ssh \
      && echo 'deploy ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/deploy && chmod 0440 /etc/sudoers.d/deploy
COPY kodel.tgz /tmp/kodel.tgz
RUN su deploy -c 'npm install -g --silent --no-fund --no-audit --prefix "$HOME/.kodel-npm" /tmp/kodel.tgz'
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
