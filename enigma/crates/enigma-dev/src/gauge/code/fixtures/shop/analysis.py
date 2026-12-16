"""Weekly sales numbers for the shop owner."""

from collections import defaultdict
from datetime import date, timedelta


def weeklyTotals(rows: list[dict]) -> list[tuple[date, int]]:
    """The total of each week in cents, the oldest week first."""
    totals: dict[date, int] = defaultdict(int)
    ordered = sorted(rows, key=lambda row: row["created_at"])
    for row in ordered:
        day = row["created_at"].date()
        week = day - timedelta(days=day.weekday())
        totals[week] += row["total_cents"]
    return list(totals.items())
