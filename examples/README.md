# Examples

Copy-and-modify shell scripts that exercise real `dvr` workflows. Each one:

- Starts with a `dvr doctor` health check and exits 2 if the bridge isn't ready
- Sticks to `--format json` + `jq` so the logic stays explicit
- Is small enough (~15-30 lines) to fork into your own workflow

| Script | What it does |
|--------|--------------|
| [`render-current-timeline.sh`](render-current-timeline.sh) | Find an H.264 preset → submit a render of the current timeline → block on `wait` |
| [`import-by-date.sh`](import-by-date.sh) | Walk an SD-card-style folder (`~/footage/<YYYY-MM-DD>/`) and import each subfolder into a per-date bin |
| [`tag-bin-for-review.sh`](tag-bin-for-review.sh) | Tag every clip in a bin "Green" for review, skipping anything already Green |
| [`markers-from-csv.sh`](markers-from-csv.sh) | Read `timecode,label` rows from a CSV and drop chapter markers on the current timeline |
| [`wait-and-notify.sh`](wait-and-notify.sh) | Block on a render job and post a native macOS notification when it terminates |
| [`with-config.sh`](with-config.sh) | Drop a project-local `.dvr/config.toml` so subsequent commands don't need to repeat `--preset / --bin / --color` |

All scripts are POSIX shell + `jq`. macOS has both out of the box; on Linux install `jq`. On Windows use Git Bash or WSL.
