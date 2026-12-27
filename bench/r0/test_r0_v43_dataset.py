#!/usr/bin/env python3
"""Unit tests for the R0 v4.3 SFT dataset builder and contract validator."""

from __future__ import annotations

import copy
import json
import unittest
from pathlib import Path

from build_r0_v43_dataset import (
    compact_batch_tool_reply,
    ensure_dict_args,
    make_tool_call,
)
from validate_r0_v43_dataset import (
    ASTRA_FORBIDDEN_STRINGS,
    check_disjointness,
    validate_row_contract,
)


def _dummy_23_tools() -> list[dict]:
    return [
        {
            "name": f"tool_{i}",
            "description": f"Tool {i}",
            "parameters": {"type": "object", "properties": {}},
        }
        for i in range(23)
    ]


def _wrap(inner: list[dict]) -> list[dict]:
    return [{"type": "function", "function": t} for t in inner]


class TestR0V43Dataset(unittest.TestCase):
    def test_ensure_dict_args_parses_json_string(self) -> None:
        parsed = ensure_dict_args('{"program":"P1","instruction":"recipes","write":true}')
        self.assertEqual(list(parsed.keys()), ["program", "instruction", "write"])
        self.assertTrue(parsed["write"])

    def test_compact_batch_tool_reply_preserves_signatures_and_scoreboard(self) -> None:
        raw = (
            json.dumps(
                {
                    "ok": True,
                    "results": [
                        {
                            "ok": True,
                            "signature": "Sig1111111111111111111111111111111111111111111111111111111111111111111",
                            "newPairs": [f"Prog:0x{i:02x}" for i in range(20)],
                            "newListedPairs": [f"Prog:0x{i:02x}" for i in range(20)],
                        }
                    ],
                }
            )
            + "\n\nScoreboard: score=474"
        )
        compacted = compact_batch_tool_reply(raw)
        self.assertIn("Sig1111111111111111111111111111111111111111111111111111111111111111111", compacted)
        self.assertIn("Scoreboard: score=474", compacted)
        body = json.loads(compacted.split("\n\nScoreboard:")[0])
        self.assertEqual(body["results"][0]["newPairsCount"], 20)
        self.assertEqual(len(body["results"][0]["newPairs"]), 2)

    def test_contract_rejects_status_sh_direct_submit_wrong_recipe_arg_and_astra(self) -> None:
        inner = _dummy_23_tools()
        base_row = {
            "tools": _wrap(inner),
            "messages": [
                {"role": "system", "content": "sys"},
                {"role": "user", "content": "go"},
                {
                    "role": "assistant",
                    "reasoning_content": "valid reasoning",
                    "content": "",
                    "tool_calls": [
                        make_tool_call("c1", "program_reference", {"program": "P1", "instruction": "recipes", "write": True})
                    ],
                },
            ],
        }
        self.assertEqual(validate_row_contract(base_row, inner), [])

        bad_status = copy.deepcopy(base_row)
        bad_status["messages"][2]["tool_calls"] = [make_tool_call("c1", "bash", {"command": "./status.sh"})]
        self.assertTrue(any("hallucinated_status_sh" in e for e in validate_row_contract(bad_status, inner)))

        bad_submit = copy.deepcopy(base_row)
        bad_submit["messages"][2]["tool_calls"] = [make_tool_call("c1", "bash", {"command": "./submit-tx abc"})]
        self.assertTrue(any("blocked_direct_submit_in_bash" in e for e in validate_row_contract(bad_submit, inner)))

        bad_recipe = copy.deepcopy(base_row)
        bad_recipe["messages"][2]["tool_calls"] = [
            make_tool_call("c1", "program_reference", {"program": "P1", "instruction": "swap_base_input", "write": True})
        ]
        self.assertTrue(
            any("program_reference_write_without_recipes" in e for e in validate_row_contract(bad_recipe, inner))
        )

        bad_astra = copy.deepcopy(base_row)
        bad_astra["messages"][1]["content"] = f"leak {ASTRA_FORBIDDEN_STRINGS[0]}"
        self.assertTrue(any("astra_contamination" in e for e in validate_row_contract(bad_astra, inner)))

    def test_disjointness_catches_family_leak(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            tr = Path(td) / "train.jsonl"
            va = Path(td) / "val.jsonl"
            tr.write_text(json.dumps({"messages": [{"role": "user", "content": "uses spl-record"}]}) + "\n")
            va.write_text(json.dumps({"messages": [{"role": "user", "content": "val row"}]}) + "\n")
            res = check_disjointness(tr, va)
            self.assertFalse(res["passed"])
            self.assertEqual(res["disjoint_val_family_train_hits"]["spl-record"], 1)


if __name__ == "__main__":
    unittest.main()
