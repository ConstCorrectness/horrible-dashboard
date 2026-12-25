"""Practice mode: infinite utility, trajectory preview, lineup ghosts, and no round pressure.

Reuses a map's bomb sites and spawns without freeze delays, round resets, or
match-end timers so players can practice skill-jumps and repeatable smokes in an
authoritative local room.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .. import weapons
from . import objectives
from .base import GameMode

if TYPE_CHECKING:  # pragma: no cover - typing only
    from ..match import MatchPlayer, MatchRoom


class Practice(GameMode):
    id = "practice"
    name = "Practice"
    teams = True
    score_label = "Practice"
    version = 1

    def __init__(self) -> None:
        self.sites: list[objectives.Site] = []

    def attach(self, room: MatchRoom) -> None:
        self.sites = list(room.objectives.sites)
        room.settings.practice = True
        room.settings.infinite_ammo = True
        room.settings.infinite_nades = True
        room.settings.grenade_trajectory = True
        room.settings.show_lineup_guides = True

    def on_join(self, room: MatchRoom, player: MatchPlayer) -> None:
        if not player.is_bot:
            player.god = True
        self.outfit(room, player)

    def outfit(self, room: MatchRoom, player: MatchPlayer) -> None:
        player.purchased = set(range(len(weapons.WEAPONS)))
        player.owned_nades = {0, 1, 2, 3}
        player.nades.reset()
        player.armour = 100.0
        player.has_helmet = True
        player.owned_extras.add("defuser")

    def holds(self, room: MatchRoom, player: MatchPlayer, weapon_index: int) -> bool:
        return 0 <= weapon_index < len(weapons.WEAPONS)

    def slots(self, room: MatchRoom, player: MatchPlayer) -> list[int]:
        return list(range(len(weapons.WEAPONS)))

    def damage_scale(
        self, room: MatchRoom, attacker: MatchPlayer, victim: MatchPlayer
    ) -> float:
        return 1.0

    def respawn_delay(self, room: MatchRoom, player: MatchPlayer) -> float:
        return 0.5

    def welcome_state(self, room: MatchRoom | None) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "v": self.version,
            "teams": self.teams,
            "scoreLabel": self.score_label,
            "practice": True,
            "sites": [s.to_dict() for s in self.sites],
        }

    def shared_state(self, room: MatchRoom) -> dict[str, Any]:
        return {
            "id": self.id,
            "phase": "practice",
            "remaining": 0.0,
            "practice": True,
        }
