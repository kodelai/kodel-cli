# A test server for the desktop's SSH installer (scripts/ssh-e2e.sh): Debian 12, as ubuntu.Dockerfile, with sudo
# that wants a password from `deploy` (root's, `kodel`, a throwaway one: the container listens on 127.0.0.1 only): the
# installer leaves linger off and says sudo wants a password; on a stand the person types it in Terminal.
FROM debian:12
ENV container=docker DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus dbus-user-session libpam-systemd openssh-server \
      ca-certificates curl git nodejs npm sudo && rm -rf /var/lib/apt/lists/*
COPY sshd.conf /etc/ssh/sshd_config.d/50-test.conf
RUN useradd -m -s /bin/bash deploy && passwd -d deploy && systemctl enable ssh \
      && echo 'root:kodel' | chpasswd \
      && printf 'Defaults:deploy rootpw\ndeploy ALL=(ALL) ALL\n' > /etc/sudoers.d/deploy && chmod 0440 /etc/sudoers.d/deploy
COPY kodel.tgz /tmp/kodel.tgz
RUN su deploy -c 'npm install -g --silent --no-fund --no-audit --prefix "$HOME/.kodel-npm" /tmp/kodel.tgz'
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
