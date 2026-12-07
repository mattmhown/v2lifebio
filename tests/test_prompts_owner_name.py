"""The live Rubi prompt must derive the owner's name from OWNER_NAME,
never hardcode it (audit finding M-5)."""

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.config import settings  # noqa: E402
from backend.prompts import (  # noqa: E402
    rubi_live_instructions,
    rubi_system_prompt,
)


def test_rubi_prompt_uses_configured_owner_name():
    assert settings.owner_name in rubi_system_prompt()
    assert "help one person, " + settings.owner_name in rubi_system_prompt()


def test_reconnect_replay_labels_owner_from_settings():
    block = rubi_live_instructions(
        dossier_text="LIFE SPINE:",
        suggestions=None,
        open_ended=False,
        continuation=True,
    )
    assert settings.owner_name in block


def test_replay_turns_block_labels_owner_from_settings():
    from backend.dossier import replay_turns_block

    block = replay_turns_block([
        {"speaker": "user", "text": "We moved to Chirnside Park."},
        {"speaker": "assistant", "text": "Go on."},
    ])
    assert block.startswith(settings.owner_name + ":")
    assert "Rubi: Go on." in block
