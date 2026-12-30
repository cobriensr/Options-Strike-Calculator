"""Tests for the stored-values table list: the shape every entry must keep.

`api/__tests__/stored-values-tables.test.ts` holds the other half, the list against the tables
the migrations create. These are rules a reader of an entry relies on, so a malformed entry
fails here. An entry that is well formed but holds a wrong value does not.
"""

from __future__ import annotations

import stored_values_tables as tables


def test_every_table_is_listed_once():
    names = [table.name for table in tables._ENTRIES]

    assert sorted({name for name in names if names.count(name) > 1}) == []
    assert sorted(set(names) & set(tables.SKIPPED)) == []
    assert sorted(tables.TABLES) == sorted(names)


def test_each_entry_can_be_cut():
    entries = tables.TABLES.values()

    assert [t.name for t in entries if t.day is None and t.ts is None] == []
    assert [t.name for t in entries if t.kind == "feed" and t.ts is None] == []
    # Each of these reads a row's time.
    assert [
        t.name for t in entries if (t.window or t.checks_day or t.sampled) and t.ts is None
    ] == []
    assert [t.name for t in entries if t.checks_day and t.day is None] == []


def test_every_exception_has_a_reason():
    assert [name for name, reason in tables.SKIPPED.items() if not reason.strip()] == []
    assert [
        (t.name, column)
        for t in tables.TABLES.values()
        for column, reason in t.ignore.items()
        if not reason.strip()
    ] == []


def test_the_row_filter_is_only_where_it_was_decided():
    assert [t.name for t in tables.TABLES.values() if t.where is not None] == [
        "strike_exposures",
        "market_snapshots",
    ]
    # `IS NOT TRUE` keeps a row whose flag is NULL.
    assert tables.TABLES["market_snapshots"].where == "is_backtest IS NOT TRUE"


def test_block_trades_are_cut_by_their_trade_date():
    """`executed_at` can be NULL, and a `cme` cut reads by `ts`: those rows were in no session."""
    table = tables.TABLES["futures_blocks"]

    assert (table.cut, table.day) == ("cash", "trade_date")


def test_every_walked_column_is_part_of_the_label():
    """Otherwise two tickers' minutes would add up under one label."""
    assert [
        t.name for t in tables.TABLES.values() if t.by_ticker and t.by_ticker not in t.group
    ] == []


def test_only_a_trimmed_table_can_be_on_trial():
    assert [t.name for t in tables.TABLES.values() if t.trial and t.keeps is None] == []


def test_no_column_is_both_ignored_and_judged():
    assert [
        (t.name, column)
        for t in tables.TABLES.values()
        for column in (*t.tape_columns, *(column for _, column in t.signed))
        if column in t.ignore
    ] == []
