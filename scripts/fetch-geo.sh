#!/bin/sh
# Downloads DB-IP's free "IP to Country Lite" database (CC BY 4.0, attribution:
# "IP Geolocation by DB-IP", https://db-ip.com). Tries this month, then last.
# Usage: scripts/fetch-geo.sh <output.mmdb>
set -eu
out="$1"
# Plain arithmetic, because BusyBox, GNU and BSD date disagree on flags.
year=$(date -u +%Y)
month=$(date -u +%m)
this="$year-$month"
if [ "$month" = "01" ]; then
  last="$((year - 1))-12"
else
  last=$(printf '%s-%02d' "$year" $((${month#0} - 1)))
fi
for month in "$this" "$last"; do
  if wget -q -O - "https://download.db-ip.com/free/dbip-country-lite-$month.mmdb.gz" 2>/dev/null | gunzip > "$out.tmp"; then
    if [ -s "$out.tmp" ]; then
      mv "$out.tmp" "$out"
      echo "country database: $month"
      exit 0
    fi
  fi
done
rm -f "$out.tmp"
echo "country database: download failed, countries come from Cloudflare only" >&2
