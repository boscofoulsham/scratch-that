# VHS script for the README GIF: `vhs demo.tape` -> demo.gif
# Needs: vhs (https://github.com/charmbracelet/vhs), git, Node 22+, and Claude
# Code installed and logged in (the two prompts below run for real).

Output demo.gif
Set Shell "bash"
Set FontSize 16
Set Width 1200
Set Height 700
Set TypingSpeed 40ms
Set Theme "Builtin Dark"

# Set up a small throwaway project, off camera.
Hide
Type "cd $(mktemp -d) && git init -q && mkdir src && printf 'export function fetchUser(id) {\n  return fetch(`/api/users/${id}`).then((r) => r.json());\n}\n' > src/api.js && printf '# my-app\n' > README.md && git add -A && git commit -qm init && clear"
Enter
Show

Type "npx scratch-that init --agent claude"
Enter
Sleep 4s

Type "claude -p 'add retries with backoff to fetchUser' > /dev/null"
Enter
Sleep 40s

Type "claude -p 'move fetchUser into src/users.js and update the README' > /dev/null"
Enter
Sleep 40s

Type "npx scratch-that list"
Enter
Sleep 3s

Type "npx scratch-that diff 1 --stat"
Enter
Sleep 3s

Type "npx scratch-that undo"
Enter
Sleep 2s
Type "y"
Enter
Sleep 3s

Type "ls src && npx scratch-that redo --yes"
Enter
Sleep 4s
