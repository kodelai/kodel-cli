# A test server for the desktop's SSH installer (scripts/ssh-e2e.sh): Fedora, as ubuntu.Dockerfile, with no Node at
# all (kodel is installed beforehand with a Node that is then removed): the installer downloads Node. No sudo either:
# the installer leaves linger off and says there is none.
FROM fedora:41
ENV container=docker
RUN dnf install -y systemd openssh-server passwd ca-certificates curl git nodejs npm tar gzip findutils procps-ng \
      && dnf clean all
COPY sshd.conf /etc/ssh/sshd_config.d/50-test.conf
RUN useradd -m -s /bin/bash deploy && passwd -d deploy && systemctl enable sshd \
      && sed -i 's/^\(auth .*pam_unix.so.*\)$/\1 nullok/' /etc/pam.d/system-auth /etc/pam.d/password-auth
COPY kodel.tgz /tmp/kodel.tgz
RUN su deploy -c 'npm install -g --silent --no-fund --no-audit --prefix "$HOME/.kodel-npm" /tmp/kodel.tgz' \
      && dnf remove -y nodejs npm && (rpm -e --nodeps sudo 2>/dev/null || true) && dnf clean all
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
