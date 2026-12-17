#!/bin/bash
# After a Homebrew install: opens the installed Seashell window in a 120x30 pseudo-terminal, waits, presses q, and
# says whether it drew its home screen. `brew test` never draws the window: rc39 passed it and crashed on open.
# Mic and computer audio stay off. Extra args are environment assignments, e.g. NODE_ENV=production.
set -u
dir="$(mktemp -d "${TMPDIR:-/tmp}/seashell-smoke.XXXXXX")"
trap 'rm -rf "$dir"' EXIT
printf '#!/bin/bash\nstty cols 120 rows 30\nexec %s\n' "${SEASHELL_BIN:-/opt/homebrew/bin/seashell}" > "$dir/open.sh"
chmod +x "$dir/open.sh"
(sleep 10; printf q) | env -u NODE_ENV "$@" SEASHELL_DISABLE_LISTENER=1 SEASHELL_DISABLE_SYSTEM_AUDIO=1 \
  script -q "$dir/out" "$dir/open.sh" >/dev/null 2>&1
status=$?
text="$(perl -pe 's/\e\[[0-9;?]*[A-Za-z]//g' "$dir/out" | tr -d '\r')"
if printf '%s' "$text" | grep -q "help" && ! printf '%s' "$text" | grep -qE "is not a function|TypeError|ReferenceError"; then
  echo "DRAWN (exit $status)"
else
  echo "FAILED (exit $status): $(printf '%s' "$text" | grep -aoE '[A-Za-z_0-9]+ is not a function|TypeError.*' | head -1)"
  exit 1
fi
