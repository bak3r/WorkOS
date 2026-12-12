# Sizing — why every run is sized to the requested work

The history behind SKILL.md § Execution and its gotcha that heavy process is not rigor.

- Size the process to the work. A small local change can use the light path. Changes with broad uncertainty benefit from separate implementation and verification.
- ISAClimb (retired 2026-10-05) ran one saved heavy shape on every ISA: first code came slowly, and verify agents outnumbered builders more than two to one.
- On 2026-10-03/04 a small fix spent longer in gates than in code and a rename dragged for hours through fixed climb machinery; the same fix was quick once done directly.
- Upstream reads a shape scoreboard from its Router; WorkOS has no router, so whether sizing holds is read from the runs' own reports and the principal's corrections.
