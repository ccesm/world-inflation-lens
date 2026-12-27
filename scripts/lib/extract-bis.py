"""Convert one bounded WS_GLI portal archive to selected API-format CSVs."""
import csv
import io
import json
import sys
import zipfile

columns, keys = json.loads(sys.argv[1])
limit = 20_000_000
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    if archive.namelist() != ["WS_GLI_csv_flat.csv"]:
        raise ValueError("Unexpected BIS ZIP members")
    member = archive.infolist()[0]
    if member.file_size > limit:
        raise ValueError("Oversized BIS CSV")
    with archive.open(member) as stream:
        data = stream.read(limit + 1)
    if len(data) != member.file_size:
        raise ValueError("Invalid BIS CSV size")

outputs = {key: io.StringIO() for key in keys}
writers = {key: csv.writer(out) for key, out in outputs.items()}
for writer in writers.values():
    writer.writerow(columns)

rows = csv.reader(io.StringIO(data.decode("utf-8-sig"), newline=""), strict=True)
names = [field.partition(":")[0] for field in next(rows)]
if sorted(names) != sorted(["STRUCTURE", "STRUCTURE_ID", "ACTION", *columns]):
    raise ValueError("Unexpected BIS bulk schema")
plain = {"TITLE", "TIME_PERIOD", "OBS_VALUE", "OBS_PRE_BREAK"}
for values in rows:
    row = dict(zip(names, values, strict=True))
    if (row["STRUCTURE"] != "dataflow" or row["ACTION"] != "I"
            or row["STRUCTURE_ID"].partition(": ")[0] != "BIS:WS_GLI(1.0)"):
        raise ValueError("Unexpected BIS STRUCTURE_ID, structure or action")
    fields = [row[c] if c in plain else row[c].partition(": ")[0] for c in columns]
    key = ".".join(fields[:8])
    if key in writers:
        writers[key].writerow(fields)

json.dump([out.getvalue() for out in outputs.values()], sys.stdout)
