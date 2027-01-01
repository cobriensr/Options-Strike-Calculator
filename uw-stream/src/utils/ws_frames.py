"""What UW's websocket frames say, for every reader of one.

Two readers parse frames: ``Router.dispatch``, and ``NetFlowHandler.run_shadow``
for the net_flow mirror's frames in ``shadow``. What they must agree on lives here.
"""

from __future__ import annotations


def is_join_ack(payload: object) -> bool:
    """Whether ``payload`` is the server's "you joined OK" reply to a join frame.

    It arrives as ``["channel", {"response": {}, "status": "ok"}]``, and is not data.
    """
    return isinstance(payload, dict) and payload.get("status") == "ok" and "response" in payload
