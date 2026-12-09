"""Tests for load_flow_alerts._load_spx_1m_closes.

The spx_candles_1m compatibility view was dropped (api migration #114), so the
loader reads index_candles_1m with an explicit symbol filter. The view had no
market_time filter, and neither does the query: every bar in the window comes
back, premarket and postmarket included.
"""

from __future__ import annotations

import pandas as pd
import pytest

import load_flow_alerts

START = pd.Timestamp("2026-04-13T13:30:00Z")
END = pd.Timestamp("2026-04-13T20:00:00Z")


class _StubEngine:
    """Stands in for the SQLAlchemy engine; counts dispose() calls."""

    def __init__(self) -> None:
        self.disposed = 0

    def dispose(self) -> None:
        self.disposed += 1


@pytest.fixture
def engine(monkeypatch: pytest.MonkeyPatch) -> _StubEngine:
    stub = _StubEngine()
    monkeypatch.setattr(load_flow_alerts, "_engine", lambda: stub)
    return stub


def test_load_spx_1m_closes_reads_index_candles(
    monkeypatch: pytest.MonkeyPatch, engine: _StubEngine
) -> None:
    captured: dict = {}

    def fake_read_sql_query(sql, con, params=None):
        captured["sql"] = sql
        captured["con"] = con
        captured["params"] = params
        return pd.DataFrame(columns=["timestamp", "close"])

    monkeypatch.setattr(pd, "read_sql_query", fake_read_sql_query)

    result = load_flow_alerts._load_spx_1m_closes(START, END)

    sql = " ".join(captured["sql"].split())
    assert "FROM index_candles_1m" in sql
    assert "symbol = 'SPX'" in sql
    assert "spx_candles_1m" not in sql
    # The dropped view carried no market_time filter; the query must not add one.
    assert "market_time" not in sql
    # The time bounds and the order survive the table swap.
    assert "timestamp BETWEEN %(start)s AND %(end)s" in sql
    assert sql.endswith("ORDER BY timestamp ASC")
    assert sql.startswith("SELECT timestamp, close FROM")
    assert captured["params"] == {
        "start": START.to_pydatetime(),
        "end": END.to_pydatetime(),
    }
    assert captured["con"] is engine
    assert engine.disposed == 1
    assert result.empty


def test_load_spx_1m_closes_query_failure_names_index_candles(
    monkeypatch: pytest.MonkeyPatch,
    engine: _StubEngine,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def failing_read_sql_query(sql, con, params=None):
        raise RuntimeError('relation "index_candles_1m" does not exist')

    monkeypatch.setattr(pd, "read_sql_query", failing_read_sql_query)

    result = load_flow_alerts._load_spx_1m_closes(START, END)

    out = capsys.readouterr().out
    assert "Warning: index_candles_1m query failed" in out
    assert "spx_candles_1m" not in out
    assert list(result.columns) == ["timestamp", "close"]
    assert result.empty
    assert engine.disposed == 1


def test_load_spx_1m_closes_coerces_rows_it_returns(
    monkeypatch: pytest.MonkeyPatch, engine: _StubEngine
) -> None:
    rows = pd.DataFrame(
        {
            "timestamp": [
                "2026-04-13T13:31:00Z",
                "2026-04-13T13:30:00Z",
                "2026-04-13T13:32:00Z",
            ],
            "close": ["5200.5", "5199.25", None],
        }
    )
    monkeypatch.setattr(pd, "read_sql_query", lambda *a, **k: rows)

    result = load_flow_alerts._load_spx_1m_closes(START, END)

    # The row with no close is dropped and the rest come back time-ordered.
    assert result["close"].tolist() == [5199.25, 5200.5]
    assert result["timestamp"].is_monotonic_increasing
    assert str(result["timestamp"].dt.tz) == "UTC"
