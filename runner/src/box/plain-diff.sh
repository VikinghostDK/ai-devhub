#!/bin/sh
# Stands in for a repository's own external diff program: git calls it with
# path old-file old-hex old-mode new-file new-hex new-mode; a plain unified diff of the two files.
[ $# -ge 7 ] || exit 0
diff -u --label "a/$1" --label "b/$1" -- "$2" "$5"
[ $? -le 1 ]
