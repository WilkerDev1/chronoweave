# ChronoWeave importers

`chronoweave_import.py` converts other trackers' exports into a ChronoWeave backup
(`chronoweave-backup-v1`). You can POST the result to `/api/v1/backup/restore` or
import it from Settings. It uses only the Python 3.9+ standard library.

```sh
# Legacy Local Tracker (prefer /api/backup: it includes attachment bytes)
curl -s http://127.0.0.1:4311/api/backup -o legacy.json
python3 chronoweave_import.py --from legacy-tracker legacy.json -o chronoweave.json

# Toggl Track "Detailed" CSV (times have no offset, so give the profile zone)
python3 chronoweave_import.py --from toggl-csv --tz Europe/Madrid 2024-*.csv --dry-run

# Simple Time Tracker (Android / Wear OS) .backup, uploaded directly
CHRONOWEAVE_TOKEN=<JWT> python3 chronoweave_import.py --from simple-time-tracker stt.backup \
  --push-url http://10.0.0.88:4311

# solidtime / Kimai / any CSV
python3 chronoweave_import.py --from generic-csv --preset kimai --day-first kimai.csv -o out.json
python3 chronoweave_import.py --from generic-csv --map start=When --map duration=Hours --map project=Bucket x.csv
```

The summary goes to stderr. `--dry-run` parses the input and prints counts only. It writes nothing and uploads nothing.
Without `-o` or `--push-url`, the backup JSON goes to stdout. Exit codes: `0` ok, `1` import/upload error,
`2` usage error.

## Mapping

| Source | ChronoWeave |
| --- | --- |
| Legacy clients/projects/tasks/tags/entries | Same ids. `startTime`/`endTime` → `segments: [{started_at, ended_at}]`, `state` `completed` or `running`. Notes, `kind`, revision and trash (`deleted_at`) are kept. Attachments keep `data_base64`. `billable` is dropped. |
| Toggl client / project / task / tags | Client / project / task / tags. `Billable`, `Amount`, `User` and `Email` are dropped. |
| STT `recordType` | Project plus a `QuickActivity` pinned to Wear OS. Hidden types are archived and not pinned. |
| STT `category` / `recordTag` | Client (first category per type) / tag. |
| Kimai `Customer` / `Activity` | Client / task. |

Notes:

- **Colors.** A project without a color gets one of the 8 swatches, picked from a hash of its name, so the same name always gets the same color. Imported colors, legacy violet `#C482BD` included, snap to the nearest swatch by hue, and greys go to slate. Use `--keep-colors` to keep legacy hex colors as they are.
- **IDs.** Legacy ids are kept. Other sources get UUIDv5 ids built from names and content. Re-running an import gives the same ids, and the same project imported from two tools gets one id.
- **Time.** All output is UTC with a trailing `Z`. When a row has no end date and the end time is earlier than the start, the entry is treated as crossing midnight. Ambiguous fall-back times are resolved with the duration column. Times that don't exist because of a spring-forward change move forward.
- **Validation.** Malformed rows are skipped with a `file:line` warning, or fail the run with `--strict`. Exact duplicates within and across input files are merged, and their tags are combined. Only one running timer is kept: the latest. Names are capped at 200 characters, descriptions at 10k, notes at 100k and tags at 100 per entry. Attachments must be 25 MiB or less, and their SHA-256 is recomputed.

## Tests

```sh
python3 -m unittest discover -s tools/importers -v
```
