# Removes only data created by the isolated test build (identifier com.posvdm.sprig.e2etest).
for t in $(cmd //c "cmdkey /list" | grep -o 'target=[^ ]*\.com\.posvdm\.sprig\.e2etest' | sed 's/^target=//'); do cmd //c "cmdkey /delete:$t" >/dev/null && echo "deleted credential $t"; done
for d in "$APPDATA/com.posvdm.sprig.e2etest" "$LOCALAPPDATA/com.posvdm.sprig.e2etest"; do [ -d "$d" ] && rm -rf "$d" && echo "removed $d"; done
