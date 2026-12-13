# Tabula benchmark

Project: 73 memories across six areas. Tokens are estimated at 4 characters each.
These are Tabula's own numbers against a naive baseline. They are not a comparison with other memory products.

## What an agent reads to get up to speed

| Approach | Tokens | vs baseline |
| --- | ---: | --- |
| Hand over every memory as JSON (naive baseline) | 4225 |  |
| Tabula full brief (default 600-token budget) | 491 | 88% less |
| Tabula brief for a stated task | 207 | 95% less |
| Tabula changes-only brief after one edit | 29 | 99% less |

## Fixed cost in every conversation

| Mode | Tokens |
| --- | ---: |
| All six tools plus instructions | 956 |
| Lite mode (resume and remember) | 564 |
| Claude Code with hooks, brief loaded for you | 0 for reading |

## Database work per read

A repeat resume is served from the stored brief in 1 round trip.

Generated 2026-12-13 by `npm run bench`.
