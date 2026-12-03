# TC-17: values of THIS machine and secret shapes, in everything the spike would commit. Prints names and counts only.
rc=0
pat() { n=$(grep -rIlE -e "$1" "$HERE" --exclude-dir=node_modules 2>/dev/null | grep -v "scenarios/leak-check.sh" | wc -l | tr -d ' '); [ "$n" != 0 ] && { echo "LEAK ($2): $n file(s): $(grep -rIlE -e "$1" "$HERE" 2>/dev/null | grep -v leak-check.sh | sed "s|$HERE/||" | tr '\n' ' ')"; rc=1; }; }
U=$(id -un); H=$(hostname -s); GN=$(git config user.name 2>/dev/null); GE=$(git config user.email 2>/dev/null)
pat "(^|[^A-Za-z0-9_])$U([^A-Za-z0-9_]|$)" "user name"; pat "$H" "host name"
[ -n "$GN" ] && pat "$GN" "git name"; [ -n "$GE" ] && pat "$GE" "git email"
pat "/Users/" "home path"; pat "/home/[a-z]" "linux home path"; pat "/var/folders" "var folders"; pat "/private/var" "private var"
pat "sk-[A-Za-z0-9]{10}" "api key shape"; pat "eyJ[A-Za-z0-9_-]{10}" "jwt shape"; pat "sk-ant-oat" "oauth token shape"
# the raw logs are not in the folder; a token typed for the container is never written by the scenarios
[ $rc = 0 ] && echo "leak-check: clean"
exit $rc
