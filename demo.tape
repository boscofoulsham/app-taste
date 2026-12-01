# VHS script for the README GIF: https://github.com/charmbracelet/vhs
# Run from the repo root after `npm install`:  vhs demo.tape
Output demo.gif
Set FontSize 14
Set Width 1200
Set Height 720
Set Theme "GitHub Light"

Type "node bin/app-taste.js check examples/onboarding-step/before.html --out .app-taste/demo-before"
Enter
Sleep 6s
Type "clear"
Enter
Type "node bin/app-taste.js check examples/onboarding-step/after.html --out .app-taste/demo-after"
Enter
Sleep 6s
