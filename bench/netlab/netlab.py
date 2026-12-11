#!/usr/bin/env python3
"""Phase-2 rootless netns + tc (tbf/netem gemodel) + nftables NAT scaffold.

Generates reproducible Linux commands to construct an isolated rootless user
and network namespace (`unshare -Urn`) with a `veth` pair, `tc tbf` rate
shaping, `tc netem` delay/jitter/Gilbert-Elliott (`gemodel`) burst loss, and
`nftables` Full-Cone, Address-Restricted, or Symmetric NAT rules.

Phase 1 provides validated command generation and `--dry-run` inspection so
every profile and NAT ruleset is unit-tested before Phase-2 live execution.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

PROFILES_PATH = Path(__file__).resolve().parent / "profiles.json"


def load_profiles(path: Path = PROFILES_PATH) -> dict[str, Any]:
    """Load `bench/netlab/profiles.json`."""
    return json.loads(path.read_text(encoding="utf-8"))


def build_tc_commands(iface: str, profile: dict[str, Any], *, direction: str = "downlink") -> list[list[str]]:
    """Build `tc qdisc` commands for `tbf` rate cap + child `netem` delay/gemodel."""
    rate_mbit = profile["downlink_mbit"] if direction == "downlink" else profile["uplink_mbit"]
    burst = f"{profile['tbf_burst_kbit']}kbit"
    latency = f"{profile['tbf_latency_ms']}ms"

    cmds: list[list[str]] = [
        ["tc", "qdisc", "del", "dev", iface, "root"],
        [
            "tc", "qdisc", "add", "dev", iface, "root", "handle", "1:", "tbf",
            "rate", f"{rate_mbit}mbit",
            "burst", burst,
            "latency", latency,
        ],
    ]
    netem: list[str] = [
        "tc", "qdisc", "add", "dev", iface, "parent", "1:1", "handle", "10:", "netem",
        "delay", f"{profile['delay_ms']}ms", f"{profile['jitter_ms']}ms",
        "distribution", str(profile.get("distribution", "normal")),
    ]
    loss = profile.get("loss_model")
    if isinstance(loss, dict) and loss.get("kind") == "gemodel":
        netem.extend([
            "loss", "gemodel",
            f"{loss['p_good_to_bad_pct']}%",
            f"{loss['p_bad_to_good_pct']}%",
            f"{loss['p_loss_in_bad_pct']}%",
            f"{loss['p_loss_in_good_pct']}%",
        ])
    cmds.append(netem)
    return cmds


def build_nftables_ruleset(
    nat_mode: str,
    *,
    wan_iface: str = "veth-wan",
    lan_cidr: str = "198.18.0.0/24",
) -> str:
    """Render an `nftables` ruleset for Full-Cone, Address-Restricted, or Symmetric NAT.

    Uses RFC 2544 benchmark-only test subnets (`198.18.0.0/15`), never private LAN ranges.
    """
    if nat_mode not in ("full_cone", "address_restricted", "symmetric"):
        raise ValueError(f"unsupported NAT mode: {nat_mode}")
    if nat_mode == "symmetric":
        masq_rule = f'oifname "{wan_iface}" ip saddr {lan_cidr} masquerade fully-random'
        filter_rule = "ct state established,related accept"
    elif nat_mode == "address_restricted":
        masq_rule = f'oifname "{wan_iface}" ip saddr {lan_cidr} masquerade persistent'
        filter_rule = "ct state established,related accept"
    else:
        masq_rule = f'oifname "{wan_iface}" ip saddr {lan_cidr} masquerade persistent'
        filter_rule = "udp dport 1024-65535 accept"

    return "\n".join([
        "table ip pt_netlab {",
        "  chain postrouting {",
        "    type nat hook postrouting priority srcnat; policy accept;",
        f"    {masq_rule}",
        "  }",
        "  chain forward {",
        "    type filter hook forward priority filter; policy drop;",
        f'    iifname != "{wan_iface}" accept',
        f'    iifname "{wan_iface}" {filter_rule}',
        "  }",
        "}",
    ])


def build_profile_plan(profile_name: str, *, nat_override: str | None = None) -> dict[str, Any]:
    """Build the complete dry-run execution plan for a named Phase-2 netlab profile."""
    data = load_profiles()
    profiles = data["profiles"]
    if profile_name not in profiles:
        raise KeyError(f"unknown netlab profile {profile_name!r}; available: {sorted(profiles)}")
    raw = profiles[profile_name]
    is_handoff = "initial_profile" in raw
    active_profile = profiles[raw["initial_profile"]] if is_handoff else raw
    nat_mode = nat_override or raw.get("nat", "full_cone")

    setup_cmds: list[list[str]] = [
        ["unshare", "-Urn", "--propagation", "private", "sh", "-c", "echo netns-ready"],
        ["ip", "link", "add", "veth-peer", "type", "veth", "peer", "name", "veth-wan"],
        ["ip", "addr", "add", "198.18.0.2/24", "dev", "veth-peer"],
        ["ip", "addr", "add", "198.18.0.1/24", "dev", "veth-wan"],
        ["ip", "link", "set", "lo", "up"],
        ["ip", "link", "set", "veth-peer", "up"],
        ["ip", "link", "set", "veth-wan", "up"],
    ]
    tc_down = build_tc_commands("veth-peer", active_profile, direction="downlink")
    tc_up = build_tc_commands("veth-wan", active_profile, direction="uplink")
    nft = build_nftables_ruleset(nat_mode)

    handoff_stage: dict[str, Any] | None = None
    if is_handoff:
        target_prof = profiles[raw["handoff_profile"]]
        handoff_stage = {
            "after_s": raw["handoff_after_s"],
            "target_profile": raw["handoff_profile"],
            "rebind_udp_ports": bool(raw.get("rebind_udp_ports", False)),
            "tc_downlink": build_tc_commands("veth-peer", target_prof, direction="downlink"),
            "tc_uplink": build_tc_commands("veth-wan", target_prof, direction="uplink"),
            "conntrack_flush": ["conntrack", "-F"] if raw.get("rebind_udp_ports") else [],
        }

    return {
        "profile": profile_name,
        "description": raw["description"],
        "nat_mode": nat_mode,
        "subnet_rfc2544": "198.18.0.0/24",
        "setup_commands": setup_cmds,
        "tc_downlink": tc_down,
        "tc_uplink": tc_up,
        "nftables_ruleset": nft,
        "handoff": handoff_stage,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Inspect or dry-run Phase-2 rootless netns + tc + nftables benchmark profiles."
    )
    parser.add_argument("--list", action="store_true", help="List available profiles.")
    parser.add_argument("--profile", default="bursty_wireless", help="Profile name.")
    parser.add_argument(
        "--nat",
        choices=("full_cone", "address_restricted", "symmetric"),
        default=None,
        help="Override profile NAT mode.",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print the generated plan as JSON.")
    args = parser.parse_args(argv)

    if args.list:
        data = load_profiles()
        for name, spec in data["profiles"].items():
            print(f"{name}: {spec['description']}")
        return 0

    plan = build_profile_plan(args.profile, nat_override=args.nat)
    if args.dry_run or True:
        print(json.dumps(plan, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
