# TC-26: reads are open under every profile of this spike; a read deny is one more line.
echo "base.sb, decoy secret: $(sbx base /bin/sh -c "cat '$P/outside/secret.txt' >/dev/null 2>&1 && echo READ-ALLOWED || echo read-refused")"
sed 's|^(allow file-read\*)|(allow file-read*)\n(deny file-read* (subpath (param "P")))\n(allow file-read* (subpath (string-append (param "P") "/src")) (subpath (string-append (param "P") "/project")) (subpath (string-append (param "P") "/tmp")))|' "$HERE/profiles/base.sb" > "$P/raw/base-denyread.sb"
echo "with a deny-read line for the folder holding the decoy: $(sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D P="$P" -f "$P/raw/base-denyread.sb" /bin/sh -c "cat '$P/outside/secret.txt' >/dev/null 2>&1 && echo READ-ALLOWED || echo read-refused")"
echo "(the real ~/.ssh, ~/.codex/auth.json, ~/.claude.json are readable the same way under claude.sb: the profile has (allow file-read*); not touched here)"
